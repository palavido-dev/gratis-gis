// SPDX-License-Identifier: AGPL-3.0-or-later
import { isPlaceholderEmail, placeholderEmail } from './placeholder-email.js';
import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { Organization, OrgRole } from '@prisma/client';
import {
  BUILTIN_BASEMAP_SEEDS,
  PRINT_TEMPLATE_STARTERS,
  STARTERS,
  THEME_STARTERS,
} from '@gratis-gis/shared-types';
import { PrismaService } from '../prisma/prisma.service.js';
import { recordGroupsSeen } from './provider-groups-seen.js';
import {
  groupsFromClaim,
  groupsStateFromClaims,
  readIdpGroupMappings,
  resolveSignInRole,
} from './idp-group-roles.js';
import { lowerAdminUnlessLast } from './last-admin.js';
import { envProviderAlias } from './provider-only.service.js';
import { parseIntEnv } from '../common/env.js';
import { isMultiTenant } from '../common/tenancy.js';
import { currentHost, hostRoutingEnabled, orgBaseUrl, type RequestHost } from '../common/tenant-host.js';
import { normalizeOrgState, orgStateAllows } from '../org-state/org-state.js';
import type { KeycloakClaims } from './jwt.strategy.js';
import {
  effectiveCapabilities,
  type CapabilityKey,
} from './capabilities.js';

export interface AuthUser {
  id: string;
  orgId: string;
  /**
   * Org slug -- the human-readable identifier we use as the value of
   * the Keycloak `org` user-attribute and as the JWT `org` claim.
   * Carry it on AuthUser so anything that mints downstream identity
   * (e.g. admin invite, service tokens) reaches for the slug rather
   * than the UUID. Passing the UUID would re-trigger the phantom-org
   * bug where auth-sync upserts a brand-new org keyed on the UUID
   * because no slug matches.
   */
  orgSlug: string;
  username: string;
  email: string;
  orgRole: OrgRole;
  /**
   * Alias of the sign-in method this request's token came through (the
   * `idp_alias` claim), or null for a password sign-in. Set by the JWT
   * strategy only; absent on API keys and other credentials.
   */
  signedInVia?: string | null;
  /**
   * The Keycloak client this request's token was issued to (the `azp` claim): `field-app` for the Android and
   * iPhone apps, `portal-web` for the portal and the browser field app. Set by the JWT strategy only; absent
   * on API keys and other credentials.
   */
  signedInClient?: string | null;
  /**
   * The request replays a record the browser field app queued while offline (header `x-gratis-offline-replay: 1`).
   * Set by the JWT strategy only. Treated like the phone apps for a list built from existing values, because the
   * queued record may predate the list and the person cannot edit it from the outbox.
   */
  offlineReplay?: boolean;
  /** When this sign-in happened, in seconds (the token's `auth_time`). Set by the JWT strategy only. */
  signedInAt?: number | null;
  /** Group IDs the user belongs to, resolved at request time. */
  groupIds: string[];
  /**
   * Effective capability set for this request, computed by combining
   * the role baseline with any per-user overrides from
   * `user_capability_override`. Use `hasCapability(user, ...)` from
   * `auth/capabilities.ts` rather than reading this directly so the
   * helper picks up unknown-key safety and stays the only place that
   * does the lookup.
   */
  capabilities: ReadonlySet<CapabilityKey>;
  /**
   * How this request authenticated. Absent means a Keycloak JWT (the
   * default for every interactive request and every synthesized
   * AuthUser in the workers), so existing code and test factories
   * need no change.
   *
   * `api_key` carries two restrictions that a browser session does
   * not, both enforced in the auth layer rather than in services:
   * keys are refused on /admin/* by AdminGuard, and a read-only key
   * is refused on unsafe HTTP methods by JwtAuthGuard. See #219.
   *
   * `esri_token` is a person who signed in to the ArcGIS-style token
   * endpoint (ArcGIS Pro, QGIS). It speaks for that person but only on
   * the FeatureServer routes, and is never accepted where a person
   * signed in to the portal itself is required.
   *
   * `print_read` is the server-side print's per-job credential. The
   * guard accepts it only on @PrintReadable() read handlers and only
   * for the item ids it carries (see print-read-credential.ts).
   */
  authKind?: 'jwt' | 'api_key' | 'print_read' | 'custom_session' | 'mcp_call' | 'ai_call' | 'esri_token';
  /**
   * Set for an assistant's per-call credential: the connection behind the
   * call and the client name the portal can vouch for (null: unverified).
   */
  mcpGrant?: { id: string; client: string | null };
  /** Set only when `authKind === 'api_key'`; drives the method gate. */
  apiKeyReadOnly?: boolean;
  /**
   * The Keycloak `sub` of the login behind this principal, set for a
   * request at an organization's own address. It names the person
   * across organizations; the member row's id does not.
   */
  loginSubject?: string;
}

/**
 * On every request the JWT strategy calls `upsertFromClaims` to keep the
 * local `user` table in sync with Keycloak, then resolves the user's group
 * memberships so authorization checks are cheap downstream.
 *
 * The built `AuthUser` is cached per Keycloak `sub` for
 * `AUTH_USER_CACHE_TTL_MS` (10 s by default). Before the cache, every
 * authenticated request paid an org read, a user read, a group read
 * and an override read; a 43-request dashboard burst that was all
 * cache hits downstream still spread to 3.7 s on those four queries
 * against the 25-connection pool. A hit now costs no database round
 * trip at all.
 *
 * What the cache does NOT skip. The JWT's signature, issuer and expiry
 * are still verified by passport on every request before this service
 * is reached; only the database projection of the user is reused. The
 * claims are part of the entry's fingerprint, so a token that carries
 * a new role or email misses and goes through the write path exactly
 * as before. `autoDisableAt` rides in the entry and the lockout is
 * re-evaluated against the clock on every hit, so an account whose
 * disable instant falls inside the TTL is still refused on the dot.
 * The `lastSeenAt` throttle is unchanged: when it is due (once per
 * minute per user), the request takes the full path and writes.
 *
 * What it costs. Prod runs two replicas and this is in-process, so a
 * role change, a group membership change or a capability override made
 * through one replica is seen by the other only when its entry
 * expires: up to the TTL. Ten seconds is acceptable because the only
 * things that can lag are grants and revocations of the DB-side
 * projection, every writer of which calls `invalidate()` on its own
 * replica, and because a revoked user's TOKEN is still checked per
 * request. A shorter TTL buys little: the burst this exists for lands
 * inside one second.
 *
 * The API key path (`ApiKeyService.resolve`) is deliberately not
 * behind this cache. A key never revisits Keycloak, so its one row
 * read is the revocation, expiry and lockout check and has to run on
 * every request regardless; that read already carries the user and
 * the org, leaving only the group and override read to save, for
 * traffic that is scripts rather than dashboards.
 */
/**
 * Display name for an organization created on first sign-in. The
 * install's own organization (DEFAULT_ORG_SLUG, gratis-gis by default)
 * takes DEFAULT_ORG_NAME, which bootstrap.sh asks for. Any other org
 * starts with its slug; admins rename it on the Branding page.
 */
export function initialOrgName(
  orgSlug: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const installSlug = env.DEFAULT_ORG_SLUG?.trim() || 'gratis-gis';
  const name = env.DEFAULT_ORG_NAME?.trim();
  return orgSlug === installSlug && name ? name : orgSlug;
}

/**
 * True for the install's master admin account: an org admin whose
 * username is PORTAL_MASTER_ADMIN ("admin" by default, the account
 * bootstrap creates). Such a row gets `is_protected`, which the admin
 * API checks before any change to it. An empty PORTAL_MASTER_ADMIN
 * turns this off, for an operator who manages the flag by hand.
 */
export function isMasterAdminAccount(
  username: string,
  orgRole: OrgRole,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const master = (env.PORTAL_MASTER_ADMIN ?? 'admin').trim();
  return master !== '' && orgRole === 'admin' && username === master;
}

/**
 * The one refusal for a token whose org cannot be used in `multi`
 * mode: the org is unknown, or the user already belongs to another
 * org. Both cases get the same words, so the answer never tells the
 * caller that some other org exists.
 */
export const NOT_ATTACHED_MESSAGE = 'This account is not attached to an organization.';

/** The 401 for an account that belongs to no organization at this address (multi mode). */
export function notAttachedError(): UnauthorizedException {
  return new UnauthorizedException({ statusCode: 401, code: 'not_attached', message: NOT_ATTACHED_MESSAGE });
}

const KNOWN_ORG_ROLES: ReadonlySet<string> = new Set(['guest', 'viewer', 'contributor', 'admin']);

/** The sign-in answer for an account whose role is not one the portal knows. It grants nothing. */
export function invalidOrgRoleError(role: string): UnauthorizedException {
  const shown = role.length > 40 ? `${role.slice(0, 40)}...` : role;
  return new UnauthorizedException({
    message: `This account has a role the portal does not know ("${shown}"). Ask your organization admin to set it to viewer, contributor or admin.`,
    code: 'invalid_org_role',
  });
}

/**
 * A signed-in login with no member row in the organization at this
 * address. It is its own type because the guard must refuse it on a
 * public route too (a credential of another org is never quietly
 * treated as signed out), and the answer says which address to use.
 * `signedInOrg` is only a hint taken from the token's own `org` claim
 * when it has one; it grants nothing.
 */
export class NotAMemberHereException extends UnauthorizedException {
  /** The verified token's claims, for a route that accepts a login with no row (an invitation). */
  readonly claims: KeycloakClaims | undefined;
  constructor(hostOrg: string, hint: string | undefined, claims?: KeycloakClaims) {
    super({
      statusCode: 401,
      code: 'org_mismatch',
      message: NOT_ATTACHED_MESSAGE,
      hostOrg,
      ...(hint !== undefined ? { signedInOrg: hint } : {}),
      ...(hint !== undefined && hostRoutingEnabled() ? { signedInOrgUrl: orgBaseUrl(hint) } : {}),
    });
    this.claims = claims;
  }
}

/**
 * A signed-in login at an address that names no organization (the
 * shared address, or no address). It has no principal. A route that
 * accepts a login with no membership gets its verified claims; every
 * other route refuses it.
 */
export class LoginWithoutAddressException extends NotAMemberHereException {
  constructor(claims: KeycloakClaims) {
    super('', undefined, claims);
  }
}

/** Sign-in refused because the org's state does not allow it (RB-12). */
export const ORG_UNUSABLE_MESSAGE = 'This organization is not available right now.';

/** The 401 for an organization whose state does not allow sign-in right now. */
export function orgUnavailableError(): UnauthorizedException {
  return new UnauthorizedException({ statusCode: 401, code: 'org_unavailable', message: ORG_UNUSABLE_MESSAGE });
}

/** True for a row that holds admin rights (the role, or the protected master account). */
function isAdminRow(row: { orgRole: string; isProtected?: boolean | null }): boolean {
  return row.orgRole === 'admin' || row.isProtected === true;
}

@Injectable()
export class AuthSyncService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  private readonly overageNotedAt = new Map<string, number>();

  /**
   * An administrator-visible note that someone's provider groups were too
   * many to read, so their role was left as it was. Once a day per person.
   */
  private noteGroupsOverage(orgId: string, claims: KeycloakClaims, userId: string | undefined): void {
    const key = `${orgId}:${claims.sub}`;
    const last = this.overageNotedAt.get(key) ?? 0;
    if (Date.now() - last < 24 * 60 * 60 * 1000) return;
    this.overageNotedAt.set(key, Date.now());
    this.log.warn(
      `Provider groups for ${JSON.stringify(claims.preferred_username)} are too many to list; their role was not changed.`,
    );
    void this.audit
      ?.record({
        orgId,
        actorUserId: userId ?? null,
        action: 'admin.security',
        targetType: 'group_mapping',
        targetId: userId ?? claims.sub,
        outcome: 'succeeded',
        detail: { op: 'groups_overage', provider: String(claims.idp_alias ?? '') },
      })
      .catch((err) => this.log.warn(`Groups overage audit write failed: ${String(err)}`));
  }

  private readonly log = new Logger(AuthSyncService.name);

  /** At most one unknown-org warning per slug in this window. */
  private static readonly UNKNOWN_ORG_LOG_INTERVAL_MS = 60_000;
  /** Bound on the slugs remembered for that throttle. */
  private static readonly UNKNOWN_ORG_LOG_MAX = 1_000;
  /** Slug to the last time its unknown-org warning was written. */
  private readonly unknownOrgLoggedAt = new Map<string, number>();

  private static readonly USER_CACHE_TTL_MS = parseIntEnv(
    'AUTH_USER_CACHE_TTL_MS',
    10_000,
    { min: 1 },
  );
  private static readonly USER_CACHE_MAX = 5_000;

  /**
   * Built principals by JWT `sub`, in LRU order (Map insertion order;
   * a hit deletes and re-inserts). Bounded by USER_CACHE_MAX so a
   * token-minting script cannot grow it without limit.
   */
  private readonly userCache = new Map<string, CachedAuthUser>();
  /**
   * Local user id to the subs cached for it, so `invalidate(userId)`
   * needs no scan. A seeded user's local id differs from their sub,
   * and admin code paths only ever know the local id.
   */
  private readonly subsByUserId = new Map<string, Set<string>>();
  /**
   * In-flight builds by sub, so the first-sign-in stampede (NextAuth
   * plus portal SSR firing together) resolves one user once instead of
   * racing N identical builds. Same shape as the seeders below.
   */
  private readonly userBuildInFlight = new Map<string, Promise<AuthUser>>();

  /**
   * Per-process cache of orgs we've already confirmed have all the
   * built-in basemap seeds. Once a process has verified an org once,
   * we skip the SELECT on every subsequent request from that org's
   * users. Reset on process restart so a freshly-introduced seed in
   * BUILTIN_BASEMAP_SEEDS gets seeded the next deploy.
   */
  private readonly basemapSeedChecked = new Set<string>();

  /**
   * Per-org in-flight promise. When a user signs in, NextAuth and the
   * portal land make multiple parallel requests against the api; each
   * one runs ensureBuiltinBasemaps in isolation, all see the same
   * empty-state SELECT, and all INSERT the full BUILTIN set. Result:
   * one row per (basemap, request) -- on first sign-in we observed
   * 3x copies of every seed.
   *
   * Coalescing by org turns N parallel callers into one in-flight
   * INSERT; the others await the same Promise and short-circuit on
   * the now-populated basemapSeedChecked Set. Cleared once the inner
   * promise resolves (success or failure) so a transient DB error
   * doesn't permanently disable seeding.
   */
  private readonly basemapSeedInFlight = new Map<string, Promise<void>>();

  /**
   * #22: per-process cache + in-flight promise for the parallel
   * "every org gets the four starter app templates" seeding pass.
   * Same coalescing pattern as the basemap seeder above.  Resets
   * on process restart so a newly-added starter (or a renamed
   * one) gets re-checked next deploy.
   */
  private readonly appTemplateSeedChecked = new Set<string>();
  private readonly appTemplateSeedInFlight = new Map<string, Promise<void>>();

  /**
   * #22: parallel coalesced seeding for the five starter theme
   * items.  Same pattern as the basemap + app-template seeders.
   */
  private readonly themeSeedChecked = new Set<string>();
  private readonly themeSeedInFlight = new Map<string, Promise<void>>();

  /**
   * #101: parallel coalesced seeding for the five starter print
   * template items.  Same coalescing pattern as the others.
   */
  private readonly printTemplateSeedChecked = new Set<string>();
  private readonly printTemplateSeedInFlight = new Map<string, Promise<void>>();

  /**
   * Per-process cache of `token sub -> last time we wrote
   * lastSeenAt`. Throttles the lastSeenAt write to once per
   * LAST_SEEN_THROTTLE_MS so the stable-state cost of an
   * authenticated request is one SELECT (the user read) and no
   * write at all. The user's actual freshness signal is bounded
   * above by this throttle, which is fine for housekeeping (we
   * measure stale users in days, not seconds).
   *
   * Keyed by the JWT `sub`, the identifier available before the row
   * is read. It must be the SAME key on read and write: an earlier
   * version read by sub but recorded by local user id, so for
   * seeded users (whose local id predates Keycloak and differs from
   * sub) the throttle never engaged and every request wrote the row
   * anyway.
   */
  private readonly lastSeenWrittenAt = new Map<string, number>();
  private static readonly LAST_SEEN_THROTTLE_MS = 60_000;

  async upsertFromClaims(claims: KeycloakClaims): Promise<AuthUser> {
    // On an install that routes by address, the address names the org
    // and the principal is this login's member row in that org. The
    // token's `org` and `org_role` claims are not read at all. Without
    // an address (single mode, or a request outside address routing)
    // the claims decide, as they always have.
    const host = isMultiTenant() ? currentHost() : undefined;
    // Address routing is on and this address names no organization: the
    // token's own org claim is not a way to pick one.
    if (host === undefined && hostRoutingEnabled()) throw new LoginWithoutAddressException(claims);
    const orgSlug = claims.org;
    if (host === undefined && !orgSlug) {
      throw new UnauthorizedException('JWT is missing required "org" claim');
    }
    const fingerprint = claimsFingerprint(claims, host !== undefined);
    const now = Date.now();
    // One person at two addresses is two principals: the cache, the
    // lastSeen throttle and the in-flight builds are all per (sub, org).
    const key = host === undefined ? claims.sub : `${claims.sub}@${host.orgId}`;

    const cached = this.userCache.get(key);
    if (cached) {
      const lastWrite = this.lastSeenWrittenAt.get(key) ?? 0;
      const lastSeenDue =
        now - lastWrite >= AuthSyncService.LAST_SEEN_THROTTLE_MS;
      if (
        cached.expiresAt > now &&
        cached.fingerprint === fingerprint &&
        !lastSeenDue
      ) {
        // Re-checked on every hit, not once at build time: the disable
        // instant can fall inside the TTL, and the cron that flips the
        // Keycloak flag may not have run yet.
        assertNotAutoDisabled(cached.autoDisableAt, cached.user.orgRole);
        this.userCache.delete(key);
        this.userCache.set(key, cached);
        return cached.user;
      }
      // Expired, or the token now says something different about this
      // person, or the lastSeenAt write is due. All three take the full
      // path, which stores a fresh entry.
      this.dropCached(key);
    }

    let inFlight = this.userBuildInFlight.get(key);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const built =
            host !== undefined
              ? await this.buildForHost(claims, host, key)
              : await this.buildFromClaims(claims, orgSlug!);
          this.storeCached(key, {
            user: built.user,
            autoDisableAt: built.autoDisableAt,
            fingerprint,
            expiresAt: Date.now() + AuthSyncService.USER_CACHE_TTL_MS,
          });
          return built.user;
        } finally {
          this.userBuildInFlight.delete(key);
        }
      })();
      this.userBuildInFlight.set(key, inFlight);
    }
    return inFlight;
  }

  /**
   * Forget the cached principal(s) for a local user id. Call after any
   * write that changes what `AuthUser` carries for them: role, group
   * membership, capability override, auto-disable, deletion. Only this
   * replica forgets; the other one lags up to the TTL (see the class
   * docblock).
   */
  invalidate(userId: string): void {
    const subs = this.subsByUserId.get(userId);
    if (!subs) return;
    for (const sub of [...subs]) this.dropCached(sub);
  }

  /**
   * Forget every cached principal. For writes whose affected set is not
   * a user list worth computing: trashing or restoring a group changes
   * the effective groups of every member at once.
   */
  invalidateAll(): void {
    this.userCache.clear();
    this.subsByUserId.clear();
  }

  private storeCached(sub: string, entry: CachedAuthUser): void {
    this.dropCached(sub);
    this.userCache.set(sub, entry);
    let subs = this.subsByUserId.get(entry.user.id);
    if (!subs) {
      subs = new Set();
      this.subsByUserId.set(entry.user.id, subs);
    }
    subs.add(sub);
    while (this.userCache.size > AuthSyncService.USER_CACHE_MAX) {
      const oldest = this.userCache.keys().next().value;
      if (oldest === undefined) break;
      this.dropCached(oldest);
    }
  }

  private dropCached(sub: string): void {
    const entry = this.userCache.get(sub);
    if (!entry) return;
    this.userCache.delete(sub);
    const subs = this.subsByUserId.get(entry.user.id);
    if (subs) {
      subs.delete(sub);
      if (subs.size === 0) this.subsByUserId.delete(entry.user.id);
    }
  }

  /**
   * The uncached path: sync the org and user rows from the claims,
   * enforce the auto-disable lockout, seed the org's built-ins, and
   * build the principal. Returns `autoDisableAt` alongside so the cache
   * can keep re-checking the lockout without re-reading the row.
   */
  private async buildFromClaims(
    claims: KeycloakClaims,
    orgSlug: string,
  ): Promise<{ user: AuthUser; autoDisableAt: Date | null }> {
    // Backward-compat: the role was renamed publisher -> contributor
    // (see migration 20260424230000) but existing JWTs minted before
    // the Keycloak realm was re-imported still carry 'publisher'.
    // Translate at the edge so a stale token doesn't crash the upsert
    // with an invalid enum value. Safe to remove after every user has
    // signed out + back in at least once against the updated realm.
    // Cast to string for the comparison because the claim type no
    // longer lists 'publisher': if the runtime value matches we
    // still want to coerce it.
    const rawRole = claims.org_role as string | undefined;
    let normalisedRole: OrgRole =
      rawRole === 'publisher'
        ? 'contributor'
        : ((rawRole as OrgRole | undefined) ?? 'viewer');

    // Defense against the admin-invite bug where the new user's `org`
    // attribute was historically set to the inviter's UUID instead of
    // their slug. If we see a UUID-shaped value, prefer looking up
    // the existing org by id rather than minting a phantom org with
    // slug = UUID, name = UUID. The invite path is fixed (we now
    // pass slug, not id), but stray Keycloak users from before the
    // fix would otherwise create garbage orgs on first login.
    const looksLikeUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orgSlug,
      );
    const multi = isMultiTenant();
    let org = looksLikeUuid
      ? await this.prisma.organization.findFirst({ where: { id: orgSlug } })
      : null;
    if (!org && multi) {
      // Multi mode: a sign-in never creates an organization. Orgs are
      // made by provisioning. An unknown slug (or an id that matches
      // no org) is refused, with nothing written.
      org = await this.prisma.organization.findFirst({
        where: { slug: orgSlug },
      });
      if (!org) {
        this.warnUnknownOrg(orgSlug);
        throw notAttachedError();
      }
    }
    if (!org) {
      // Read first, create only on a miss. This used to be an upsert
      // with an empty update, which Prisma still issues as a write
      // (row lock, WAL) on every authenticated request for an org that
      // has existed since install. The create is an upsert so two
      // first-ever requests racing on a brand new org cannot collide
      // on the slug's unique index.
      org = await this.prisma.organization.findFirst({
        where: { slug: orgSlug },
      });
      if (!org) {
        // A brand new organization has no group mappings, so the token's own role is the answer.
        // Refuse an unknown one before the organization row is made for it.
        if (!KNOWN_ORG_ROLES.has(normalisedRole)) throw invalidOrgRoleError(String(normalisedRole));
        org = await this.prisma.organization.upsert({
          where: { slug: orgSlug },
          update: {},
          create: { slug: orgSlug, name: initialOrgName(orgSlug) },
        });
      }
    }
    // A sign-in through a method whose provider groups are mapped to
    // roles takes its role from those groups, on every sign-in (#1032).
    // The token's own org_role stays the answer for every other login.
    const mappings = readIdpGroupMappings(org.idpGroupMappings);
    const mapping =
      typeof claims.idp_alias === 'string' && Object.hasOwn(mappings, claims.idp_alias)
        ? mappings[claims.idp_alias]
        : undefined;
    // Taken before the groups decide, because it is the role that was
    // given by hand or by the installer (groups never write it).
    const tokenRole = normalisedRole;
    if (typeof claims.idp_alias === 'string') {
      void recordGroupsSeen(this.prisma, org.id, claims.idp_alias, groupsFromClaim(claims.idp_groups));
    }
    if (mapping !== undefined) {
      const decided = resolveSignInRole(
        mapping,
        groupsStateFromClaims(claims.idp_groups, claims.idp_groups_overage).groups,
        tokenRole,
      );
      normalisedRole = decided.role;
    }
    // A role the portal does not know is refused with a plain sentence, before anything is
    // written for it (a group mapping above always yields a known role).
    if (!KNOWN_ORG_ROLES.has(normalisedRole)) throw invalidOrgRoleError(String(normalisedRole));
    if (multi) this.assertOrgUsable(org, normalisedRole);

    // We key on `username` rather than Keycloak's `sub`. The local user.id is
    // our own stable identifier (possibly seeded or provisioned before the user
    // ever touched Keycloak), while `sub` is the IdP's opaque id. Keying on
    // username means a seeded `admin` and a Keycloak-authenticated `admin`
    // resolve to the same row, and downstream FKs (items, group memberships)
    // remain stable even if the IdP is swapped out or the sub changes.
    // After both the org and the user exist (the user upsert happens
    // below), make sure the org has its built-in basemap items seeded.
    // Seeding is idempotent: the helper only inserts rows for
    // seededKey markers that are missing. Kept on the auth-sync path
    // so any first sign-in against a fresh org immediately gets a
    // working basemap library without a separate admin step.
    // We run it AFTER the user upsert below so the owner assignment
    // can reference a real user.
    // Decide whether we should refresh `lastSeenAt` on this request.
    // We rate-limit it to once per LAST_SEEN_THROTTLE_MS per user so
    // hot-path auth doesn't write to the user row on every API call.
    const now = Date.now();
    const lastWrite = this.lastSeenWrittenAt.get(claims.sub) ?? 0;
    const writeLastSeen =
      now - lastWrite >= AuthSyncService.LAST_SEEN_THROTTLE_MS;

    // #365: some Keycloak users (the public-preview demo accounts in
    // particular) are provisioned without an email attribute and the
    // token therefore has no `email` claim. The local `user.email`
    // column is non-nullable, so passing through `undefined` would
    // crash the write with PrismaClientValidationError on every
    // authed request from that user. Synthesize a deterministic
    // placeholder so the write always succeeds; if Keycloak later
    // starts sending a real email the next request overwrites it.
    // A token email that is itself the placeholder counts as no email.
    const email =
      (isPlaceholderEmail(claims.email) ? undefined : claims.email) ??
      placeholderEmail(claims.preferred_username);

    // Read-first sync. The previous shape was an unconditional
    // upsert whose update branch rewrote email/fullName/orgRole/
    // orgId on EVERY authenticated request even when nothing had
    // changed: pure WAL churn, plus row-lock serialization when a
    // burst of parallel requests (a 30-tile map load) all queued on
    // the same user row. Steady state is now read-only: when the
    // row exists, the claims match, and the lastSeenAt throttle
    // window has not elapsed, no write happens at all. A write only
    // fires when the profile actually changed in Keycloak or the
    // throttle expired, and then only with the fields that need it.
    // Found by username first. When the username changed in Keycloak the
    // row is still the one with this id, and every refusal below must
    // apply to it too, so a rename cannot get past a disable or delete.
    const existing =
      (await this.prisma.user.findFirst({
        where: { username: claims.preferred_username },
      })) ??
      (await this.prisma.user.findFirst({ where: { id: claims.sub } }));
    // A service account has no sign-in. No login, by password or provider, may take its row, update it or give it
    // a role, whatever name or e-mail the login carries.
    if (existing !== null && existing.kind === 'service') {
      this.log.error(`Refused sign-in: ${JSON.stringify(claims.preferred_username)} is the name of a service account, which has no sign-in.`);
      throw notAttachedError();
    }
    // A login that came through an outside sign-in provider may not take
    // over a row by name alone. The provider decides the name and the
    // e-mail it asserts, so a row that belongs to someone else (already
    // signed in, or made ahead of a first sign-in with a different
    // e-mail) stays theirs. Password logins are unaffected.
    if (
      existing !== null &&
      typeof claims.idp_alias === 'string' &&
      existing.subject !== claims.sub &&
      // Rows made by a first login use the login id as their own id and
      // may have no subject written yet.
      existing.id !== claims.sub &&
      !(
        existing.subject === null &&
        // A row that carries admin rights is never handed to a provider sign-in on a matching name and e-mail alone.
        !isAdminRow(existing) &&
        claims.email_verified === true &&
        typeof claims.email === 'string' &&
        !isPlaceholderEmail(claims.email) &&
        existing.email.toLowerCase() === claims.email.trim().toLowerCase()
      )
    ) {
      this.log.error(
        existing.subject === null && isAdminRow(existing)
          ? `Refused sign-in: provider login for ${JSON.stringify(claims.preferred_username)} matches an administrator row that has never signed in. Have that administrator sign in once with their portal password first.`
          : `Refused sign-in: provider login for ${JSON.stringify(claims.preferred_username)} would take over an existing member row`,
      );
      throw notAttachedError();
    }
    // The protected master account keeps its own role: a provider group
    // never demotes it.
    if (mapping !== undefined && existing?.isProtected === true) {
      normalisedRole = existing.orgRole;
    } else if (
      mapping !== undefined &&
      groupsStateFromClaims(claims.idp_groups, claims.idp_groups_overage).state === 'overage'
    ) {
      // The provider left the groups out because there are too many to
      // list, so they are unknown. Keep the role the person already has;
      // someone new gets the method's default role. Say so to the admins.
      normalisedRole = existing?.orgRole ?? mapping.defaultRole;
      this.noteGroupsOverage(org.id, claims, existing?.id);
    } else if (
      existing !== null &&
      existing.orgRole === 'admin' &&
      normalisedRole !== 'admin' &&
      typeof claims.idp_alias === 'string'
    ) {
      // A move away from admin at a provider sign-in, whatever caused it
      // (a group mapping, one that was removed, or the account's own
      // role). Never lowers the last working admin. The emergency admin
      // signs in with a password and does not count as that one.
      const outcome = await lowerAdminUnlessLast(this.prisma, {
        orgId: org.id,
        userId: existing.id,
        newRole: normalisedRole,
        emergencyUserId: org.breakGlassUserId ?? null,
        emergencyUsername: process.env.GRATIS_BREAK_GLASS_USER?.trim() || undefined,
        requiredProvider: envProviderAlias() ?? org.signInProviderOnly ?? null,
      });
      if (outcome === 'kept') {
        normalisedRole = 'admin';
        this.log.warn(
          `Sign-in would remove admin from ${JSON.stringify(claims.preferred_username)}, the last working admin. Role kept; give someone else admin first.`,
        );
      }
    }
    // Soft-deleted accounts must not authenticate via a still-valid
    // Keycloak JWT. API keys already refuse deletedAt (api-key.service);
    // mirror that here before any upsert writes lastSeenAt or revives
    // profile fields (SEC-jwt-deletedAt).
    if (existing !== null && existing.deletedAt !== null) {
      throw new UnauthorizedException({ message: 'This account is deleted. Contact your organization admin.', code: 'account_deleted' });
    }
    // A disabled account's access token is still valid offline until
    // it expires. The API key path already refuses disabled_at; the
    // JWT path let a just-offboarded user keep working for minutes.
    if (existing !== null && (existing.disabledAt ?? null) !== null) {
      throw new UnauthorizedException({ message: 'This account is disabled. Contact your organization admin.', code: 'account_disabled' });
    }
    // Multi mode: a token never moves a user to another org. A row
    // that already belongs to a different org is refused and left as
    // it is. Moving a user is an operator action.
    if (multi && existing !== null && existing.orgId !== org.id) {
      this.log.error(
        `Refused sign-in: user ${existing.id} (${JSON.stringify(existing.username)}) belongs to org ${existing.orgId} but the token names org ${JSON.stringify(orgSlug)} (${org.id})`,
      );
      throw notAttachedError();
    }
    // fullName only counts as changed when the token carries a name:
    // Prisma skips undefined fields, so the old upsert also left
    // fullName untouched for tokens without a `name` claim.
    // The master admin is marked protected the first time it is seen.
    // The migration that added the flag only marked rows that already
    // existed, and on a fresh install the user table is empty at that
    // point, so without this no install made later ever had a
    // protected account.
    // Which method this sign-in came through; empty for a password.
    const providerAlias = typeof claims.idp_alias === 'string' ? claims.idp_alias : null;
    const protectNow =
      isMasterAdminAccount(claims.preferred_username, normalisedRole) &&
      (existing === null || !existing.isProtected);
    const claimsChanged =
      protectNow ||
      existing === null ||
      existing.email !== email ||
      (claims.name !== undefined && existing.fullName !== claims.name) ||
      existing.orgRole !== normalisedRole ||
      (existing.lastProviderAlias ?? null) !== providerAlias ||
      existing.orgId !== org.id ||
      existing.username !== claims.preferred_username ||
      existing.subject !== claims.sub;

    const user =
      existing !== null && !claimsChanged && !writeLastSeen
        ? existing
        : await this.prisma.user.upsert({
            // Kept as an upsert rather than create-or-update so the
            // first-sign-in stampede (NextAuth + portal SSR firing in
            // parallel) can't race two creates into a unique-violation
            // on username; the race loser just lands in the update
            // branch.
            // The row found by username above, or the Keycloak id for a
            // new person (create below uses the same id), so a race
            // between two first requests still lands in the update.
            where: { id: existing?.id ?? claims.sub },
            update: {
              ...(claimsChanged
                ? {
                    email,
                    fullName: claims.name,
                    orgRole: normalisedRole,
                    lastProviderAlias: providerAlias,
                    subject: claims.sub,
                    username: claims.preferred_username,
                    // Multi mode never writes orgId on an update: the
                    // check above refuses a mismatch, and this keeps a
                    // row created by a racing request where it is.
                    ...(multi ? {} : { orgId: org.id }),
                  }
                : {}),
              ...(protectNow ? { isProtected: true } : {}),
              ...(writeLastSeen ? { lastSeenAt: new Date() } : {}),
            },
            create: {
              // New users (not seeded) adopt Keycloak's sub as their local id, so
              // the two systems stay aligned when there's no prior record.
              id: claims.sub,
              subject: claims.sub,
              orgId: org.id,
              username: claims.preferred_username,
              email,
              // A person with no first or last name at the provider has no
              // `name` claim: the row still needs one, so use the username.
              fullName: claims.name ?? claims.preferred_username,
              orgRole: normalisedRole,
              lastProviderAlias: providerAlias,
              isProtected: protectNow,
              lastSeenAt: new Date(),
            },
          });
    if (writeLastSeen) {
      // Record the write so the throttle holds for the next minute.
      // Whenever writeLastSeen is true a write definitely happened
      // (either the update's lastSeenAt or the create's), including
      // for brand-new users, whose unseen map entry always makes
      // writeLastSeen true on their first request in this process.
      this.lastSeenWrittenAt.set(claims.sub, now);
    }

    // Defense in depth if a concurrent soft-delete or disable raced the upsert.
    if (user.deletedAt === null && (user.disabledAt ?? null) !== null) {
      throw new UnauthorizedException({ message: 'This account is disabled. Contact your organization admin.', code: 'account_disabled' });
    }
    if (user.deletedAt !== null) {
      throw new UnauthorizedException({ message: 'This account is deleted. Contact your organization admin.', code: 'account_deleted' });
    }
    // Multi mode, defense in depth: a request that raced this one may
    // have created the row in another org between the read and the
    // upsert. The update above did not move it; refuse the request.
    if (multi && user.orgId !== org.id) {
      this.log.error(
        `Refused sign-in: user ${user.id} (${JSON.stringify(user.username)}) belongs to org ${user.orgId} but the token names org ${JSON.stringify(orgSlug)} (${org.id})`,
      );
      throw notAttachedError();
    }

    // Auto-disable enforcement (#85). When auto_disable_at is in
    // the past, refuse the request immediately so even a delayed
    // cron sweep can't leak access. The cron flips the Keycloak
    // `enabled` flag in bulk so the next sign-in stops at the SSO
    // gate; in the meantime the local API rejects every call.
    // Org admins are exempt via the admin form so a stray
    // auto_disable_at on an admin account can't lock them out,
    // but we double-gate here in case someone toggled the field
    // directly in the DB. The cached path re-runs this same check.
    assertNotAutoDisabled(user.autoDisableAt, user.orgRole);

    // Seed built-in basemap items if this org is missing any. We
    // cache "this org has been verified this process lifetime" in
    // memory so the SELECT only fires once per org per process; this
    // turns ensureBuiltinBasemaps into a no-op for every authenticated
    // request after the first one. New seeds added in a deploy are
    // picked up automatically because the cache is per-process.
    //
    // Parallel callers (NextAuth + portal-web SSR all firing on first
    // sign-in) share a single in-flight promise so we don't trigger N
    // concurrent INSERTs that each see the same empty state. The first
    // arrival kicks off the work; everyone else awaits the same
    // Promise. Once it settles we mark the org as checked and drop the
    // in-flight entry so a transient failure doesn't permanently
    // disable seeding.
    //
    // Multi mode skips all four seeders below: a new org gets its
    // built-ins when it is provisioned, not on a sign-in.
    if (!multi && !this.basemapSeedChecked.has(org.id)) {
      let inFlight = this.basemapSeedInFlight.get(org.id);
      if (!inFlight) {
        inFlight = (async () => {
          try {
            await this.ensureBuiltinBasemaps(org.id, user.id);
            this.basemapSeedChecked.add(org.id);
          } finally {
            this.basemapSeedInFlight.delete(org.id);
          }
        })();
        this.basemapSeedInFlight.set(org.id, inFlight);
      }
      await inFlight;
    }

    // #22: same coalesced-seeding pattern for the four starter
    // app_template items.  Idempotent (skipped per-process once
    // an org is confirmed; idempotent against the DB via the
    // seed_kind unique check inside the seeder).
    if (!multi && !this.appTemplateSeedChecked.has(org.id)) {
      let inFlight = this.appTemplateSeedInFlight.get(org.id);
      if (!inFlight) {
        inFlight = (async () => {
          try {
            await this.ensureBuiltinAppTemplates(org.id, user.id);
            this.appTemplateSeedChecked.add(org.id);
          } finally {
            this.appTemplateSeedInFlight.delete(org.id);
          }
        })();
        this.appTemplateSeedInFlight.set(org.id, inFlight);
      }
      await inFlight;
    }

    // #22: the same dance for the five starter theme items.
    if (!multi && !this.themeSeedChecked.has(org.id)) {
      let inFlight = this.themeSeedInFlight.get(org.id);
      if (!inFlight) {
        inFlight = (async () => {
          try {
            await this.ensureBuiltinThemes(org.id, user.id);
            this.themeSeedChecked.add(org.id);
          } finally {
            this.themeSeedInFlight.delete(org.id);
          }
        })();
        this.themeSeedInFlight.set(org.id, inFlight);
      }
      await inFlight;
    }

    // #101: the same dance for the five starter print template
    // items.
    if (!multi && !this.printTemplateSeedChecked.has(org.id)) {
      let inFlight = this.printTemplateSeedInFlight.get(org.id);
      if (!inFlight) {
        inFlight = (async () => {
          try {
            await this.ensureBuiltinPrintTemplates(org.id, user.id);
            this.printTemplateSeedChecked.add(org.id);
          } finally {
            this.printTemplateSeedInFlight.delete(org.id);
          }
        })();
        this.printTemplateSeedInFlight.set(org.id, inFlight);
      }
      await inFlight;
    }

    const principal = await this.principalFor(
      {
        id: user.id,
        orgId: user.orgId,
        username: user.username,
        email: user.email,
        orgRole: user.orgRole,
      },
      org.slug,
    );
    return { user: principal, autoDisableAt: user.autoDisableAt };
  }

  /**
   * The principal for a request at an organization's own address: this
   * login's member row in that organization, and nothing from the
   * token's `org` or `org_role` claims (a person can belong to several
   * organizations, so the token cannot name one).
   *
   * A sign-in never creates a member row here. A person with no row in
   * this organization is refused with the same words as an unknown
   * organization, so the answer does not say which it was. A row made
   * before it knew its login (provisioning) has no subject yet; it is
   * taken over once, by id or by username, and then keyed by subject.
   */
  private async buildForHost(
    claims: KeycloakClaims,
    host: RequestHost,
    key: string,
  ): Promise<{ user: AuthUser; autoDisableAt: Date | null }> {
    const org = await this.prisma.organization.findFirst({ where: { id: host.orgId } });
    if (!org) throw notAttachedError();

    let member = await this.prisma.user.findFirst({
      where: { orgId: org.id, subject: claims.sub },
    });
    // A login through an outside sign-in provider may take over a row
    // that has no login yet only when that provider belongs to this
    // organization (its `org` claim is set by the provider's own
    // mapper). A provider of another organization cannot claim it.
    const providerFromElsewhere = typeof claims.idp_alias === 'string' && claims.org !== host.slug;
    if (!member && !providerFromElsewhere) {
      // By id first. By username only with a verified e-mail that matches
      // the e-mail on the row, as an invitation accept requires.
      member =
        (isUuid(claims.sub)
          ? await this.prisma.user.findFirst({
              where: { orgId: org.id, subject: null, id: claims.sub, kind: 'person' },
            })
          : null) ?? null;
      if (!member && claims.email_verified === true && claims.email && !isPlaceholderEmail(claims.email)) {
        const byName = await this.prisma.user.findFirst({
          where: { orgId: org.id, subject: null, username: claims.preferred_username, kind: 'person' },
        });
        // An administrator row is not handed to a provider sign-in on name and e-mail alone.
        const providerOnAdmin = typeof claims.idp_alias === 'string' && byName !== null && isAdminRow(byName);
        if (byName && !providerOnAdmin && byName.email.toLowerCase() === claims.email.trim().toLowerCase()) member = byName;
      }
    }
    if (!member) throw new NotAMemberHereException(host.slug, claims.org, claims);

    // A removed member is not a member here. The answer is the same as for
    // anyone else without a row, so a new invitation can bring them back.
    if (member.deletedAt !== null) throw new NotAMemberHereException(host.slug, claims.org, claims);
    if ((member.disabledAt ?? null) !== null) {
      throw new UnauthorizedException({ message: 'This account is disabled. Contact your organization admin.', code: 'account_disabled' });
    }
    this.assertOrgUsable(org, member.orgRole);

    // Copy the login's own details (name, e-mail) and fill in the
    // subject. Role, username and organization stay as the member row
    // has them: they belong to this organization, not to the login.
    const now = Date.now();
    const lastWrite = this.lastSeenWrittenAt.get(key) ?? 0;
    const writeLastSeen = now - lastWrite >= AuthSyncService.LAST_SEEN_THROTTLE_MS;
    const email = (isPlaceholderEmail(claims.email) ? undefined : claims.email) ?? member.email;
    const changed =
      member.subject !== claims.sub ||
      member.email !== email ||
      (claims.name !== undefined && member.fullName !== claims.name);
    let row = member;
    if (changed || writeLastSeen) {
      // Taking over a row that has no subject yet must lose to a request
      // that took it first, so the write only matches while it is empty.
      const taking = member.subject === null;
      const data = {
        subject: claims.sub,
        email,
        ...(claims.name !== undefined ? { fullName: claims.name } : {}),
        ...(writeLastSeen ? { lastSeenAt: new Date() } : {}),
      };
      if (taking) {
        const done = await this.prisma.user.updateMany({
          where: { id: member.id, subject: null },
          data,
        });
        if (done.count !== 1) throw new NotAMemberHereException(host.slug, claims.org, claims);
        row = { ...member, ...data };
      } else {
        row = await this.prisma.user.update({ where: { id: member.id }, data });
      }
      if (writeLastSeen) this.lastSeenWrittenAt.set(key, now);
    }
    if (row.deletedAt !== null || (row.disabledAt ?? null) !== null || row.orgId !== org.id) {
      throw notAttachedError();
    }
    assertNotAutoDisabled(row.autoDisableAt, row.orgRole);

    const principal = await this.principalFor(
      {
        id: row.id,
        orgId: row.orgId,
        username: row.username,
        email: row.email,
        orgRole: row.orgRole,
      },
      org.slug,
    );
    return { user: { ...principal, loginSubject: claims.sub }, autoDisableAt: row.autoDisableAt };
  }

  /**
   * Multi mode only: refuse a sign-in to an org that may not be used
   * (RB-12; the rules are the table in org-state/org-state.ts). Called
   * on the uncached build path, so a cached principal is not stopped
   * here; the global OrgStateGuard stops its requests.
   */
  private assertOrgUsable(org: Organization, role: OrgRole): void {
    // An org still being set up is not usable: nobody signs in until
    // provisioning has finished every step.
    if (org.state === 'provisioning') {
      throw orgUnavailableError();
    }
    if (orgStateAllows(normalizeOrgState(org.state), 'signin', { isAdmin: role === 'admin' })) {
      return;
    }
    throw orgUnavailableError();
  }

  /**
   * Warn that a token named an org this install does not have. At most
   * once per slug per UNKNOWN_ORG_LOG_INTERVAL_MS, so one bad account
   * retrying cannot flood the log.
   */
  private warnUnknownOrg(orgSlug: string): void {
    const now = Date.now();
    const last = this.unknownOrgLoggedAt.get(orgSlug);
    if (
      last !== undefined &&
      now - last < AuthSyncService.UNKNOWN_ORG_LOG_INTERVAL_MS
    ) {
      return;
    }
    if (this.unknownOrgLoggedAt.size >= AuthSyncService.UNKNOWN_ORG_LOG_MAX) {
      this.unknownOrgLoggedAt.clear();
    }
    this.unknownOrgLoggedAt.set(orgSlug, now);
    this.log.warn(
      `Refused sign-in: the token names org ${JSON.stringify(orgSlug)}, which does not exist`,
    );
  }

  /**
   * The AuthUser a stored user WOULD hold if they were the caller.
   *
   * For code that has to answer "what can this person see" about
   * someone who is not making the request: the feature validator
   * resolves a layer's pick-list references as the layer's OWNER sees
   * them, so an author cannot learn a list's contents by pointing a
   * domain at it and probing.
   *
   * Null for a deleted or unknown user. No lockout checks beyond
   * that: this principal is used to evaluate the sharing policy, not
   * to grant a session. The API-key path keeps its own builder
   * because it also carries the key's read-only flag and runs
   * lockout checks that belong to a live credential.
   */
  async principalForUserId(userId: string): Promise<AuthUser | null> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId },
      include: { org: { select: { slug: true } } },
    });
    if (!user || user.deletedAt !== null) return null;
    return this.principalFor(
      {
        id: user.id,
        orgId: user.orgId,
        username: user.username,
        email: user.email,
        orgRole: user.orgRole,
      },
      user.org.slug,
    );
  }

  /**
   * The principal behind a session opened at an org's own address.
   * The session lookup already proved host, org, verified domain and
   * enabled member; this repeats the member checks against the live row
   * (deleted, disabled, auto-disabled, org state) and builds the same
   * principal a sign-in at the org address would. Null when any check
   * fails, so the caller answers 401, never anonymous.
   */
  async principalForCustomSession(memberId: string, orgId: string): Promise<AuthUser | null> {
    const org = await this.prisma.organization.findFirst({ where: { id: orgId } });
    if (!org) return null;
    const member = await this.prisma.user.findFirst({ where: { id: memberId, orgId: org.id } });
    if (!member || member.deletedAt !== null || (member.disabledAt ?? null) !== null) return null;
    try {
      this.assertOrgUsable(org, member.orgRole);
      assertNotAutoDisabled(member.autoDisableAt, member.orgRole);
    } catch {
      return null;
    }
    const principal = await this.principalFor(
      {
        id: member.id,
        orgId: member.orgId,
        username: member.username,
        email: member.email,
        orgRole: member.orgRole,
      },
      org.slug,
    );
    return { ...principal, authKind: 'custom_session' };
  }

  /** Shared tail of the two builders above: groups, overrides, capabilities. */
  private async principalFor(
    user: {
      id: string;
      orgId: string;
      username: string;
      email: string;
      orgRole: OrgRole;
    },
    orgSlug: string,
  ): Promise<AuthUser> {
    // Exclude memberships whose group is in the trash. Otherwise an item
    // shared to a soft-deleted group would still match this user's
    // effective groupIds and grant read access, which would defeat
    // the purpose of moving the group to the recycle bin.
    const memberships = await this.prisma.groupMember.findMany({
      where: { userId: user.id, group: { deletedAt: null } },
      select: { groupId: true },
    });

    // Per-user capability overrides. Joined into AuthUser as the
    // effective capability set so `hasCapability(user, ...)` is a
    // hot-path Set lookup rather than a database round-trip.
    const overrides = await this.prisma.userCapabilityOverride.findMany({
      where: { userId: user.id },
      select: { capability: true, enabled: true },
    });
    const capabilities = effectiveCapabilities(user.orgRole, overrides);

    return {
      id: user.id,
      orgId: user.orgId,
      orgSlug,
      username: user.username,
      email: user.email,
      orgRole: user.orgRole,
      groupIds: memberships.map((m) => m.groupId),
      capabilities,
    };
  }

  /**
   * Put the built-in starters (basemaps, app templates, themes, print
   * templates) in an org that has none yet, owned by `ownerId` unless
   * the org already has an admin. Each seeder skips what is there, so
   * this is safe to repeat. Multi mode never seeds on sign-in; org
   * setup calls this instead.
   */
  async seedOrgDefaults(orgId: string, ownerId: string): Promise<void> {
    await this.ensureBuiltinBasemaps(orgId, ownerId);
    await this.ensureBuiltinAppTemplates(orgId, ownerId);
    await this.ensureBuiltinThemes(orgId, ownerId);
    await this.ensureBuiltinPrintTemplates(orgId, ownerId);
  }

  /**
   * Starters this org purged, as "<item type>/<seed kind>" (04-8).
   * An item that still exists, even in the trash, already stops a
   * reseed; this covers the ones the trash purge removed for good.
   */
  private async dismissedSeedKinds(orgId: string): Promise<Set<string>> {
    const org = await this.prisma.organization.findFirst({
      where: { id: orgId },
      select: { dismissedSeedKinds: true },
    });
    return new Set(org?.dismissedSeedKinds ?? []);
  }

  /**
   * For each built-in basemap seed, insert an item row if the org
   * doesn't already have one with that `seededKey`. The caller passes
   * `fallbackOwnerId` (the user who just signed in) to use when the
   * org has no admin yet; if an admin exists, they own the seed
   * instead, matching the migration's behaviour for existing orgs.
   */
  private async ensureBuiltinBasemaps(
    orgId: string,
    fallbackOwnerId: string,
  ): Promise<void> {
    const existingKeys = await this.prisma.item.findMany({
      where: { orgId, type: 'basemap' },
      select: { data: true },
    });
    const have = new Set<string>();
    for (const row of existingKeys) {
      const key = (row.data as { seededKey?: unknown } | null)?.seededKey;
      if (typeof key === 'string') have.add(key);
    }
    let missing = BUILTIN_BASEMAP_SEEDS.filter(
      (s) => !have.has(s.seededKey),
    );
    if (missing.length === 0) return;
    const dismissed = await this.dismissedSeedKinds(orgId);
    missing = missing.filter(
      (s) => !dismissed.has(`basemap/basemap:${s.seededKey}`),
    );
    if (missing.length === 0) return;

    const admin = await this.prisma.user.findFirst({
      where: { orgId, orgRole: 'admin' },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const ownerId = admin?.id ?? fallbackOwnerId;

    // seedKind puts each basemap under the partial unique index on
    // (org_id, type, seed_kind) that the other starters use, and
    // skipDuplicates turns a second replica's identical insert into a
    // no-op. The in-flight map only coalesced callers in one process,
    // so a new org's first sign-in burst across two replicas used to
    // get every basemap twice.
    await this.prisma.item.createMany({
      skipDuplicates: true,
      data: missing.map((seed) => ({
        orgId,
        ownerId,
        type: 'basemap' as const,
        seedKind: `basemap:${seed.seededKey}`,
        title: seed.title,
        description: seed.description,
        tags: ['built-in'],
        data: {
          version: 1,
          kind: 'tile-url',
          tileUrl: seed.tileUrl,
          attribution: seed.attribution,
          seededKey: seed.seededKey,
        },
        access: 'org' as const,
      })),
    });
  }

  /**
   * #22: For each built-in starter app template, insert an
   * `app_template` item row if the org doesn't already have one
   * with that `seed_kind`.  Idempotent: if the admin previously
   * deleted a starter, this will not re-create it, in the trash or
   * after a purge (dismissedSeedKinds; the housekeeping
   * "Restore starter templates" button is the explicit way to bring
   * them back).  Idempotent on first-run: the seed_kind check
   * prevents duplicates if two processes race.
   *
   * Each starter's CustomAppData blueprint is captured at seed
   * time, so editing the seed function and redeploying does NOT
   * mutate existing items.  Org admins own their starter items
   * outright and can edit them freely.
   */
  private async ensureBuiltinAppTemplates(
    orgId: string,
    fallbackOwnerId: string,
  ): Promise<void> {
    const existing = await this.prisma.item.findMany({
      where: { orgId, type: 'app_template', seedKind: { not: null } },
      select: { seedKind: true },
    });
    const have = new Set<string>();
    for (const row of existing) {
      if (row.seedKind) have.add(row.seedKind);
    }
    let missing = STARTERS.filter((s) => !have.has(s.kind));
    if (missing.length === 0) return;
    const dismissed = await this.dismissedSeedKinds(orgId);
    missing = missing.filter((s) => !dismissed.has(`app_template/${s.kind}`));
    if (missing.length === 0) return;

    // Prefer the org's first admin so the seed items match the
    // ownership model existing orgs would have on a manual create.
    // Fall back to the signed-in user only when the org has no
    // admin yet (very early in org bootstrap).
    const admin = await this.prisma.user.findFirst({
      where: { orgId, orgRole: 'admin' },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const ownerId = admin?.id ?? fallbackOwnerId;

    await this.prisma.item.createMany({
      data: missing.map((starter) => ({
        orgId,
        ownerId,
        type: 'app_template' as const,
        title: starter.label,
        description: starter.description,
        tags: ['built-in', ...starter.tags],
        data: starter.seed() as unknown as object,
        access: 'org' as const,
        seedKind: starter.kind,
      })),
      // Belt-and-suspenders with the partial unique index on
      // (org_id, type, seed_kind).  If a sibling replica wins the
      // INSERT race for any starter, the conflicting row is
      // silently skipped here instead of the whole createMany
      // failing.  The other replica still owns the row, which is
      // what we want.
      skipDuplicates: true,
    });
  }

  /**
   * #22: For each built-in theme starter, insert a `theme` item
   * row if the org doesn't already have one with that seed_kind.
   * Idempotent on first run via the seed_kind check.  Admin can
   * later delete one without it coming back automatically (the
   * housekeeping "Restore starter themes" button is the explicit
   * way).
   */
  private async ensureBuiltinThemes(
    orgId: string,
    fallbackOwnerId: string,
  ): Promise<void> {
    const existing = await this.prisma.item.findMany({
      where: { orgId, type: 'theme', seedKind: { not: null } },
      select: { seedKind: true },
    });
    const have = new Set<string>();
    for (const row of existing) {
      if (row.seedKind) have.add(row.seedKind);
    }
    let missing = THEME_STARTERS.filter((s) => !have.has(s.kind));
    if (missing.length === 0) return;
    const dismissed = await this.dismissedSeedKinds(orgId);
    missing = missing.filter((s) => !dismissed.has(`theme/${s.kind}`));
    if (missing.length === 0) return;

    const admin = await this.prisma.user.findFirst({
      where: { orgId, orgRole: 'admin' },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const ownerId = admin?.id ?? fallbackOwnerId;

    await this.prisma.item.createMany({
      data: missing.map((starter) => ({
        orgId,
        ownerId,
        type: 'theme' as const,
        title: starter.label,
        description: starter.description,
        tags: ['built-in'],
        data: {
          version: 1,
          swatch: starter.swatch,
          tokens: starter.tokens,
        } as unknown as object,
        access: 'org' as const,
        seedKind: starter.kind,
      })),
      // See ensureBuiltinAppTemplates for the rationale; same
      // cross-replica race risk applies here.
      skipDuplicates: true,
    });
  }

  /**
   * #101: For each built-in print template starter, insert a
   * `print_template` item row if the org doesn't already have one
   * with that seed_kind.  Same idempotent + restore-via-housekeeping
   * pattern as the theme + app_template seeders.
   */
  private async ensureBuiltinPrintTemplates(
    orgId: string,
    fallbackOwnerId: string,
  ): Promise<void> {
    const existing = await this.prisma.item.findMany({
      where: { orgId, type: 'print_template', seedKind: { not: null } },
      select: { seedKind: true },
    });
    const have = new Set<string>();
    for (const row of existing) {
      if (row.seedKind) have.add(row.seedKind);
    }
    let missing = PRINT_TEMPLATE_STARTERS.filter((s) => !have.has(s.kind));
    if (missing.length === 0) return;
    const dismissed = await this.dismissedSeedKinds(orgId);
    missing = missing.filter((s) => !dismissed.has(`print_template/${s.kind}`));
    if (missing.length === 0) return;

    const admin = await this.prisma.user.findFirst({
      where: { orgId, orgRole: 'admin' },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const ownerId = admin?.id ?? fallbackOwnerId;

    await this.prisma.item.createMany({
      data: missing.map((starter) => ({
        orgId,
        ownerId,
        type: 'print_template' as const,
        title: starter.label,
        description: starter.description,
        tags: ['built-in', ...starter.tags],
        data: starter.seed() as unknown as object,
        access: 'org' as const,
        seedKind: starter.kind,
      })),
      skipDuplicates: true,
    });
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids are uuids; a lookup by an id that is not one would fail in the database. */
function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

/** One cached principal and what has to still hold for it to be served. */
interface CachedAuthUser {
  user: AuthUser;
  /** Re-checked against the clock on every hit; see `assertNotAutoDisabled`. */
  autoDisableAt: Date | null;
  /** `claimsFingerprint` of the token that built it. */
  fingerprint: string;
  expiresAt: number;
}

/**
 * The claims that feed the user row. A token whose fingerprint differs
 * from the cached entry's means Keycloak changed something about this
 * person (role, email, name, org), and the request must take the write
 * path so the local row and the principal follow.
 */
function claimsFingerprint(claims: KeycloakClaims, byAddress = false): string {
  // By address, org and role come from the member row, not the token,
  // so a changed claim is not a change.
  return JSON.stringify([
    claims.preferred_username,
    byAddress ? null : (claims.org ?? null),
    byAddress ? null : (claims.org_role ?? null),
    claims.email ?? null,
    claims.name ?? null,
    // Provider groups decide the role for a mapped method.
    byAddress ? null : (claims.idp_alias ?? null),
    byAddress ? null : groupsFromClaim(claims.idp_groups).sort(),
    byAddress ? null : groupsFromClaim(claims.idp_groups_overage).length > 0,
  ]);
}

/**
 * The auto-disable lockout (#85), shared by the build path and every
 * cache hit. Admins are exempt so a stray timestamp cannot lock the
 * org out of its own admin.
 */
function assertNotAutoDisabled(
  autoDisableAt: Date | null,
  orgRole: OrgRole,
): void {
  if (
    autoDisableAt !== null &&
    autoDisableAt.getTime() <= Date.now() &&
    orgRole !== 'admin'
  ) {
    throw new UnauthorizedException({ message: 'This account is disabled. Contact your organization admin.', code: 'account_disabled' });
  }
}

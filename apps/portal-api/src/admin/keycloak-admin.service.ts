// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';

import { isMultiTenant } from '../common/tenancy.js';
import {
  SAML_PRESET_ATTRIBUTES,
  assertSafeMetadataText,
  checkImportedSaml,
  enforcedSamlSettings,
  samlFactsDigest,
  samlFactsOf,
  samlSafetyProblems,
  type SamlFacts,
  type SamlPreset,
} from './saml-metadata.js';
import { envProviderAlias } from '../auth/provider-only.service.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { isAdminAuthError, startStartupTask } from './startup-retry.js';
import { SystemSettingsService } from '../notifications/system-settings.service.js';
import {
  qgisRedirectUris,
  qgisRedirectsChanged,
} from './qgis-redirects.js';
import {
  assertMicrosoftSecretAccepted,
  assertSpecificMicrosoftTenant,
  idpThemeKind,
  THEME_KIND_KEY,
  microsoftTenantOf,
  anyTenantNamed,
  readMicrosoftEndpoints,
} from './microsoft-tenant.js';

/**
 * Thin wrapper around Keycloak's Admin REST API.
 *
 * Keycloak exposes admin endpoints under
 *   {KEYCLOAK_URL}/admin/realms/{realm}/...
 *
 * We authenticate with a confidential service-account client that has
 * `manage-users`, `manage-realm`, `view-identity-providers`, and
 * `manage-identity-providers` from the realm-management client.
 * The client credentials live in env vars:
 *
 *   KEYCLOAK_ADMIN_CLIENT_ID     (e.g. "portal-api-admin")
 *   KEYCLOAK_ADMIN_CLIENT_SECRET
 *
 * Tokens returned by Keycloak are cached in-process until ~60s before
 * their advertised expiry. This means `manage-users` doesn't become a
 * per-request roundtrip, and lets the controller stay dumb about auth.
 *
 * All outbound calls use the built-in global `fetch` (Node 18+).
 */
interface TokenCache {
  accessToken: string;
  /** Absolute epoch ms at which this token should be considered stale. */
  expiresAt: number;
}

export interface KeycloakUserRep {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  enabled: boolean;
  emailVerified?: boolean;
  requiredActions?: string[];
  createdTimestamp?: number;
  attributes?: Record<string, string[]>;
  /** Convenience: combined name for display. */
  fullName?: string;
  /**
   * Populated by createUser() / resetPassword() flows when the user
   * was created/updated successfully but the setup or password-reset
   * email could not be sent (typically realm SMTP not configured).
   * The caller decides whether to surface this; the user row is real
   * and usable either way, so we don't fail the whole operation.
   */
  setupEmailError?: string;
}

/**
 * Keycloak refused a new account because the username or email is
 * taken (its 409). Callers decide on the type or the 409 status, never
 * on the message text.
 */
export class AccountExistsException extends ConflictException {
  constructor() {
    super('A user with that username or email already exists.');
  }
}

export interface KeycloakUserCreateInput {
  username: string;
  email: string;
  firstName?: string;
  lastName?: string;
  /** When true, sends a Keycloak email with UPDATE_PASSWORD action. */
  sendSetupEmail?: boolean;
  /** Optional initial org role attribute; stored as user attribute
   *  `org_role` since Keycloak doesn't have a first-class role field
   *  mapping here without custom mappers. */
  orgRole?: 'guest' | 'viewer' | 'contributor' | 'admin';
  /** Optional org slug; stored on the user attribute `org`. */
  org?: string;
  enabled?: boolean;
  /** Actions Keycloak makes the person do at next sign-in. */
  requiredActions?: Array<'UPDATE_PASSWORD' | 'VERIFY_EMAIL' | 'UPDATE_PROFILE'>;
}

export interface KeycloakUserUpdateInput {
  firstName?: string;
  lastName?: string;
  email?: string;
  enabled?: boolean;
  orgRole?: 'guest' | 'viewer' | 'contributor' | 'admin';
}

/** Longest any one call to Keycloak may take when provisioning, well under the call lease. */
const KEYCLOAK_CALL_TIMEOUT_MS = 15_000;

/**
 * The settings of a SAML method that stay when its metadata is replaced: what the portal and the admin set, not what
 * the provider's metadata decides. Everything else comes from the new metadata, so no setting of the old provider
 * (a logout address, an artifact address, a certificate) is left behind, whatever this Keycloak version imports.
 */
const SAML_KEPT_KEYS = ['syncMode', 'gratisDomain', 'entityId', 'guiOrder', 'hideOnLoginPage'];

/** A call to Keycloak that gives up after KEYCLOAK_CALL_TIMEOUT_MS unless the caller set its own signal. */
function keycloakFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS) });
}

/** Keycloak's default idle limit for offline sessions, in days. */
const OFFLINE_IDLE_DEFAULT_DAYS = 30;


@Injectable()
export class KeycloakAdminService implements OnApplicationBootstrap {
  private readonly logger = new Logger(KeycloakAdminService.name);
  private tokenCache: TokenCache | null = null;
  private provisionerTokenCache: TokenCache | null = null;

  constructor(
    private readonly settings: SystemSettingsService,
    private readonly leader: LeaderElectionService,
  ) {}

  /**
   * On boot, push our SMTP_* env vars into the Keycloak realm so that
   * Keycloak's built-in flows (invite emails, forgot-password, email
   * verification) deliver through the same relay our notifications
   * platform uses. Without this, a fresh dev/prod install hits
   * "Failed to send execute actions email" / 500 the first time an
   * admin clicks Invite, because the realm has no smtpServer config.
   *
   * Failures here are logged and swallowed: the admin Keycloak client
   * may not be configured yet (first run), Keycloak might still be
   * coming up, or the service-account might lack manage-realm. None
   * of those should crash portal-api's bootstrap.
   *
   * Idempotent: PUT /admin/realms/{realm} replaces the smtpServer
   * map, so repeated startups converge on the same config.
   *
   * Multi-replica safety: when N>1 portal-api replicas boot at the
   * same time, two concurrent PUTs against the same realm race
   * inside Keycloak's REALM_SMTP_CONFIG upsert (DELETE-then-INSERT
   * across separate JDBC transactions), and the loser surfaces as a
   * 409 "Realm with same name exists" plus a unique-constraint
   * violation in the Keycloak postgres logs. The end-state config is
   * still correct (whichever replica wins writes the right values),
   * but the noise hides real errors. Gating boot-time sync behind
   * the cron leader lock serializes the work to one replica per
   * boot wave. The admin-triggered path (saveSmtp on PUT
   * /admin/notifications/smtp) intentionally remains ungated since
   * it's already a single-request operation.
   *
   * Why onApplicationBootstrap and not onModuleInit: the leader
   * lock is acquired asynchronously inside LeaderElectionService's
   * own onModuleInit, and Nest does not strictly serialize
   * onModuleInit hooks across modules even when the import graph
   * looks like it should. Running our gating check from
   * onApplicationBootstrap (which fires only after every module's
   * onModuleInit chain has resolved) ensures leader.shouldRun() has
   * its final value.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.isConfigured()) return;
    // Only one replica per boot wave performs the realm-side
    // bootstrap. Non-leaders rely on the leader's converged state
    // and, in the rare leader-handoff case, the next leader's own
    // boot wave will re-sync. See class doc above.
    if (!this.leader.holdsLock()) {
      this.logger.log(
        'Skipping Keycloak realm bootstrap on this replica: another process holds the cron-leader lock. ' +
          'The admin can still trigger a sync at any time via PUT /admin/notifications/smtp.',
      );
      return;
    }
    await startStartupTask({
      label: 'Keycloak realm bootstrap',
      log: this.logger,
      attempt: (retry) => this.realmBootstrapAttempt(retry),
      beforeRetry: () => this.forgetAdminToken(),
    });
  }

  /**
   * Drop the cached admin token. One minted before the realm gave the
   * admin client its Keycloak scope lacks it; the next call mints a
   * new one.
   */
  forgetAdminToken(): void {
    this.tokenCache = null;
  }

  /**
   * One pass over the realm-side start-up tasks. Returns false when a
   * step was refused with 401 or 403 and is worth another try (the
   * admin client's Keycloak scope may land a moment after this
   * process starts), true otherwise. `quiet` keeps a repeat attempt
   * from logging the same warnings again.
   */
  private async realmBootstrapAttempt(quiet: boolean): Promise<boolean> {
    // A replica that lost the cron-leader lock stops retrying.
    if (quiet && !this.leader.holdsLock()) return true;
    let refused = false;
    const failed = (err: unknown, message: string): void => {
      if (isAdminAuthError(err)) refused = true;
      if (!quiet) this.logger.warn(message);
    };
    // Self-heal: if the admin service-account client doesn't have
    // manage-realm yet, grant it now so the SMTP sync below can
    // succeed. Idempotent and safe to call repeatedly. Failure here
    // is logged but doesn't block bootstrap -- a misconfigured admin
    // client can't grant itself a role it doesn't already have, and
    // we'd rather the portal start than refuse to come up. (#139)
    try {
      await this.ensureManageRealm();
    } catch (err) {
      failed(err,
        `Could not auto-grant manage-realm to admin service-account: ` +
          `${String(err)}. The admin Keycloak client needs realm-admin ` +
          `(or just manage-realm directly) for SMTP sync to work.`,
      );
    }
    // Tighten the QGIS client's loopback redirect on realms that were
    // imported before that URI required a port separator. Idempotent.
    // Failure does not stop startup.
    try {
      await this.ensureQgisRedirects();
    } catch (err) {
      failed(err,
        `Could not update the qgis-plugin redirect URIs: ${String(err)}.`,
      );
    }
    // Rules for portal passwords on realms made before the template had
    // them. Never overwrites a policy the operator set. Idempotent.
    // Only the cron leader writes: a realm update replaces the whole attribute
    // map, so two replicas could undo each other's settings.
    if (this.leader.holdsLock()) {
      try {
        await this.ensurePasswordPolicy();
      } catch (err) {
        // Any failure is worth another try (Keycloak not up yet, a 5xx, a refusal).
        refused = true;
        failed(err, `Could not set the password rules on the realm: ${String(err)}. Retrying.`);
      }
    }
    // An operator who forces provider-only sign-in with the environment gets
    // the same Keycloak side as an admin who turns it on in the app: no
    // password reset link, and no way to link a provider identity to an
    // existing account. Idempotent.
    const forced = isMultiTenant() ? null : envProviderAlias();
    if (forced !== null) {
      try {
        await this.setResetPasswordAllowed(false);
        await this.setAccountLinking(forced);
        // Whoever holds the account role directly still has the way round.
        // The admin page refuses to turn the switch on in that case; here
        // the switch is already forced, so say it loudly and keep checking.
        const holders = await this.accountRoleHolders();
        if (holders.users.length > 0 || holders.groups.length > 0) {
          this.logger.error(
            'Provider-only sign-in is forced, but these hold the Keycloak account role directly and can still link a provider identity: ' +
              [...holders.users.map((n) => `user ${n}`), ...holders.groups.map((n) => `group ${n}`)].slice(0, 20).join(', ') +
              '. Remove the role from them in Keycloak.',
          );
          refused = true;
        }
      } catch (err) {
        this.logger.error(`Could not close account linking for provider-only sign-in: ${String(err)}. Retrying.`);
        // Retry on the next attempt: a half-closed switch must not stay quiet.
        refused = true;
      }
    }
    // Skip the sync when SMTP isn't configured yet (no DB row, no
    // env). The admin can configure SMTP via /admin/notifications
    // and saveSmtp() will trigger the sync at that point.
    const cfg = await this.settings.getSmtpConfig();
    if (!cfg || !cfg.host) return !refused;
    try {
      await this.syncRealmSmtp();
    } catch (err) {
      failed(err,
        `Could not sync SMTP config to Keycloak realm: ${String(err)}. ` +
          `Invite emails will fail until the realm has smtpServer ` +
          `configured (Keycloak admin console -> realm settings -> Email).`,
      );
    }
    return !refused;
  }

  /**
   * Base URL of the Keycloak server for server-to-server admin REST
   * calls and the client-credentials token mint.
   *
   * Prefers `KEYCLOAK_INTERNAL_URL` (eg `http://keycloak:8080` inside
   * the docker compose network) so admin REST traffic bypasses the
   * Caddy edge.  In prod the public hostname (KEYCLOAK_URL) has
   * `/admin/*` blocked at Caddy to keep the realm admin surface off
   * the public internet; portal-api's own admin calls would otherwise
   * 404 against that block, even though they run inside the docker
   * network.  Falls back to KEYCLOAK_URL when no internal URL is set
   * (single-host dev, or any deploy where the public URL is also
   * internally reachable).
   *
   * Issuer + JWKS lookups in jwt.strategy.ts still use KEYCLOAK_URL
   * because the JWT `iss` claim is the public hostname; that path is
   * not gated by the Caddy admin block.
   */
  private get keycloakUrl(): string {
    const url =
      process.env.KEYCLOAK_INTERNAL_URL ??
      process.env.KEYCLOAK_URL ??
      'http://localhost:8080';
    return url.replace(/\/$/, '');
  }

  /** Realm we operate against. */
  private get realm(): string {
    return process.env.KEYCLOAK_REALM ?? 'gratis-gis';
  }

  private get adminClientId(): string | undefined {
    return process.env.KEYCLOAK_ADMIN_CLIENT_ID;
  }
  private get adminClientSecret(): string | undefined {
    return process.env.KEYCLOAK_ADMIN_CLIENT_SECRET;
  }

  /**
   * Whether the admin integration is configured. Controllers can use
   * this to surface a clear 503 ("admin API not configured") rather
   * than a cryptic Keycloak error when an operator forgot the env vars.
   */
  isConfigured(): boolean {
    return Boolean(this.adminClientId && this.adminClientSecret);
  }

  /** Fetch and cache an admin access token via client_credentials grant. */
  private async getAccessToken(): Promise<string> {
    return this.fetchToken(this.adminClientId, this.adminClientSecret, 'admin');
  }

  /**
   * Whether the narrow account that edits the web client is set up.
   * There is no fallback to the API's own account: that account must
   * never be given client rights, and address registration only runs
   * in the operator path.
   */
  addressRegistrationConfigured(): boolean {
    return Boolean(
      process.env.KEYCLOAK_PROVISIONER_CLIENT_ID &&
        process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET,
    );
  }

  /** Token for the address-registration calls on the web client. */
  private async getClientEditToken(): Promise<string> {
    const id = process.env.KEYCLOAK_PROVISIONER_CLIENT_ID;
    const secret = process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET;
    if (!id || !secret) {
      throw new ServiceUnavailableException(
        'Address registration is not configured (KEYCLOAK_PROVISIONER_CLIENT_ID / _SECRET are not set)',
      );
    }
    return this.fetchToken(id, secret, 'provisioner');
  }

  private async fetchToken(
    clientId: string | undefined,
    clientSecret: string | undefined,
    which: 'admin' | 'provisioner',
  ): Promise<string> {
    if (!clientId || !clientSecret) {
      throw new ServiceUnavailableException(
        'Keycloak admin API is not configured (missing client id / secret)',
      );
    }

    const now = Date.now();
    const cache = which === 'admin' ? this.tokenCache : this.provisionerTokenCache;
    if (cache && cache.expiresAt > now) {
      return cache.accessToken;
    }

    const tokenUrl = `${this.keycloakUrl}/realms/${this.realm}/protocol/openid-connect/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });

    let res: Response;
    try {
      res = await keycloakFetch(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.error(`Keycloak token endpoint unreachable: ${String(err)}`);
      throw new BadGatewayException(
        'Could not reach Keycloak to obtain an admin token',
      );
    }

    if (!res.ok) {
      const text = await res.text();
      this.logger.error(
        `Keycloak token fetch failed: ${res.status} ${res.statusText} :: ${text}`,
      );
      throw new BadGatewayException(
        `Keycloak token fetch failed (${res.status}). Check client id / secret and service-account role mappings.`,
      );
    }

    const json = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    // Refresh 60s before expiry to avoid race-at-the-edge failures.
    const expiresAt = Date.now() + (json.expires_in - 60) * 1000;
    const fresh = { accessToken: json.access_token, expiresAt };
    if (which === 'admin') this.tokenCache = fresh;
    else this.provisionerTokenCache = fresh;
    return json.access_token;
  }

  /**
   * Build an admin endpoint URL inside the target realm. Callers
   * encode any id they splice in: the user routes take `:id` from the
   * request, and a raw `../clients` would reach another admin path
   * with the service account's token.
   */
  private adminUrl(path: string): string {
    return `${this.keycloakUrl}/admin/realms/${this.realm}${path}`;
  }

  /**
   * People whose account carries a user attribute with this exact value, for
   * a few pages at most. Used to find hand-given admins whose portal role was
   * lowered by a group mapping.
   */
  async findUsersByAttribute(
    name: string,
    value: string,
    limit = 1000,
  ): Promise<{ users: KeycloakUserRep[]; capped: boolean }> {
    const token = await this.getAccessToken();
    const out: KeycloakUserRep[] = [];
    const PAGE = 200;
    for (let first = 0; out.length < limit; first += PAGE) {
      const qs = new URLSearchParams({
        q: `${name}:${value}`,
        first: String(first),
        max: String(PAGE),
        briefRepresentation: 'false',
      });
      const res = await keycloakFetch(this.adminUrl(`/users?${qs.toString()}`), {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        throw new BadGatewayException(`Keycloak user search failed: ${res.status} ${res.statusText}`);
      }
      const rows = (await res.json()) as KeycloakUserRep[];
      out.push(...rows);
      if (rows.length < PAGE) return { users: out, capped: false };
    }
    // The limit was reached with more pages possibly left.
    return { users: out, capped: true };
  }

  /** GET /users or /users?search=... */
  async listUsers(opts: {
    search?: string;
    idpAlias?: string;
    first?: number;
    max?: number;
  } = {}): Promise<KeycloakUserRep[]> {
    const token = await this.getAccessToken();
    const qs = new URLSearchParams();
    if (opts.search) qs.set('search', opts.search);
    if (opts.idpAlias) qs.set('idpAlias', opts.idpAlias);
    qs.set('first', String(opts.first ?? 0));
    qs.set('max', String(opts.max ?? 100));
    qs.set('briefRepresentation', 'false');
    const res = await keycloakFetch(this.adminUrl(`/users?${qs.toString()}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak listUsers failed: ${res.status} ${res.statusText}`,
      );
    }
    const rows = (await res.json()) as KeycloakUserRep[];
    // Attach a display-friendly fullName so UI code doesn't have to
    // concat first+last everywhere.
    return rows.map((r) => ({
      ...r,
      fullName: combineName(r.firstName, r.lastName, r.username),
    }));
  }

  /**
   * Usernames (lowercased) of every client's service-account user.
   * Keycloak leaves these users out of GET /users and /users/count, so
   * a caller that treats "absent from the user list" as "deleted" has
   * to exclude them using this set. One client listing plus one
   * lookup per client that has service accounts enabled.
   */
  async listServiceAccountUsernames(): Promise<Set<string>> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const res = await keycloakFetch(this.adminUrl('/clients?first=0&max=1000'), {
      headers,
    });
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak client list failed: ${res.status} ${res.statusText}`,
      );
    }
    const clients = (await res.json()) as Array<{
      id: string;
      serviceAccountsEnabled?: boolean;
    }>;
    const names = new Set<string>();
    for (const c of clients) {
      if (!c.serviceAccountsEnabled) continue;
      const saRes = await keycloakFetch(
        this.adminUrl(`/clients/${c.id}/service-account-user`),
        { headers },
      );
      if (!saRes.ok) {
        throw new BadGatewayException(
          `Keycloak service-account lookup failed: ${saRes.status} ${saRes.statusText}`,
        );
      }
      const sa = (await saRes.json()) as { username?: string };
      if (sa.username) names.add(sa.username.toLowerCase());
    }
    return names;
  }

  /**
   * Resolve a Keycloak user id from a username via
   * GET /users?username=<exact>&exact=true. Returns null when nothing
   * matches. Seeded / pre-Keycloak local rows carry a different local
   * user.id than their Keycloak sub (auth-sync upserts by username and
   * never rewrites the id), so any admin action that starts from a
   * local id must resolve through the username first, or the write
   * hits a nonexistent Keycloak id and 404s.
   */
  async findUserIdByUsername(username: string): Promise<string | null> {
    const token = await this.getAccessToken();
    const qs = new URLSearchParams({
      username,
      exact: 'true',
      max: '1',
      briefRepresentation: 'true',
    });
    const res = await keycloakFetch(this.adminUrl(`/users?${qs.toString()}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak findUserIdByUsername failed: ${res.status} ${res.statusText}`,
      );
    }
    const rows = (await res.json()) as Array<{ id?: string }>;
    return rows[0]?.id ?? null;
  }

  /**
   * The accounts that hold exactly this username or exactly this email
   * (at most a few each; the email is skipped when empty), with their attributes. Used to tell whether a taken
   * address belongs to the caller's organization.
   */
  async findAccountsByUsernameOrEmail(
    username: string,
    email: string | undefined,
  ): Promise<KeycloakUserRep[]> {
    const token = await this.getAccessToken();
    const found = new Map<string, KeycloakUserRep>();
    const lookups: Array<readonly ['username' | 'email', string]> = [['username', username]];
    if (email) lookups.push(['email', email]);
    for (const [field, value] of lookups) {
      const qs = new URLSearchParams([
        [field, value],
        ['exact', 'true'],
        ['max', '5'],
        ['briefRepresentation', 'false'],
      ]);
      const res = await keycloakFetch(this.adminUrl(`/users?${qs.toString()}`), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new BadGatewayException(
          `Keycloak user lookup failed: ${res.status} ${res.statusText}`,
        );
      }
      for (const row of (await res.json()) as KeycloakUserRep[]) {
        if (typeof row.id === 'string') found.set(row.id, row);
      }
    }
    return [...found.values()];
  }

  /**
   * Whether the Keycloak user with exactly this username exists and is
   * enabled. One small request, for callers that would otherwise page
   * through the whole realm to answer it.
   */
  async isUsernameEnabled(username: string): Promise<boolean> {
    const token = await this.getAccessToken();
    const qs = new URLSearchParams({
      username,
      exact: 'true',
      max: '1',
      briefRepresentation: 'true',
    });
    const res = await keycloakFetch(this.adminUrl(`/users?${qs.toString()}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak isUsernameEnabled failed: ${res.status} ${res.statusText}`,
      );
    }
    const rows = (await res.json()) as Array<{ enabled?: boolean }>;
    return rows[0]?.enabled === true;
  }

  async getUser(
    id: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<KeycloakUserRep> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(id)}`), {
      headers: { authorization: `Bearer ${token}` },
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    if (res.status === 404) {
      throw new NotFoundException(`Keycloak user ${id} not found`);
    }
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak getUser failed: ${res.status} ${res.statusText}`,
      );
    }
    const row = (await res.json()) as KeycloakUserRep;
    return {
      ...row,
      fullName: combineName(row.firstName, row.lastName, row.username),
    };
  }

  /**
   * POST /users then GET /users?username=... to fetch the newly-created
   * id. Optionally triggers Keycloak's setup email (UPDATE_PASSWORD +
   * VERIFY_EMAIL actions) so the invitee can establish their password
   * out-of-band.
   */
  async createUser(
    input: KeycloakUserCreateInput,
  ): Promise<KeycloakUserRep> {
    const token = await this.getAccessToken();
    const attributes: Record<string, string[]> = {};
    if (input.orgRole) attributes.org_role = [input.orgRole];
    if (input.org) attributes.org = [input.org];
    const body = {
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      enabled: input.enabled ?? true,
      attributes,
      ...(input.requiredActions ? { requiredActions: input.requiredActions } : {}),
    };
    const res = await keycloakFetch(this.adminUrl('/users'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.text();
      // Keycloak answers 409 when the username or email is taken. That
      // is a client conflict, not an upstream failure, so the web UI can
      // tell it apart from a Keycloak outage (502).
      if (res.status === 409) throw new AccountExistsException();
      throw new BadGatewayException(
        `Keycloak createUser failed: ${res.status} ${res.statusText}`,
      );
    }
    // Keycloak returns 201 with a Location header pointing at the new user.
    const location = res.headers.get('location');
    if (!location) {
      throw new InternalServerErrorException(
        'Keycloak did not return a Location header for the created user.',
      );
    }
    const id = location.split('/').pop();
    if (!id) {
      throw new InternalServerErrorException(
        'Could not parse new user id from Location header.',
      );
    }

    let setupEmailError: string | undefined;
    if (input.sendSetupEmail) {
      // The user row in Keycloak is the source of truth -- if email
      // delivery fails (realm SMTP misconfigured, relay down, etc.) we
      // still want the row so an admin can retry the email later or
      // share the password-set URL out-of-band. Capture the error and
      // attach it to the rep instead of throwing.
      try {
        await this.sendExecuteActionsEmail(id, [
          'UPDATE_PASSWORD',
          'VERIFY_EMAIL',
        ]);
      } catch {
        setupEmailError = 'smtp_unavailable';
        this.logger.warn(`Setup email failed for user id ${id}`);
      }
    }
    const rep = await this.getUser(id);
    if (setupEmailError) rep.setupEmailError = setupEmailError;
    return rep;
  }

  async updateUser(
    id: string,
    patch: KeycloakUserUpdateInput,
  ): Promise<KeycloakUserRep> {
    const token = await this.getAccessToken();
    // PUT /users/{id} is a full replacement for the writeable fields.
    // We read-modify-write so partial updates don't clobber attributes.
    const current = await this.getUser(id);
    const attributes = { ...(current.attributes ?? {}) };
    if (patch.orgRole !== undefined) attributes.org_role = [patch.orgRole];

    const body: Record<string, unknown> = {
      firstName: patch.firstName ?? current.firstName,
      lastName: patch.lastName ?? current.lastName,
      email: patch.email ?? current.email,
      enabled: patch.enabled ?? current.enabled,
      attributes,
    };
    // A new address is unproven. Keycloak's admin API keeps the old
    // emailVerified flag on a PUT, so clear it and ask the user to
    // verify on the next sign-in. Without this, whoever changed the
    // address could use "Forgot password" on it straight away.
    if (
      patch.email !== undefined &&
      patch.email.trim().toLowerCase() !== (current.email ?? '').trim().toLowerCase()
    ) {
      body.emailVerified = false;
      body.requiredActions = Array.from(
        new Set([...(current.requiredActions ?? []), 'VERIFY_EMAIL']),
      );
    }
    const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(id)}`), {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (res.status === 404) {
      throw new NotFoundException(`Keycloak user ${id} not found`);
    }
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak updateUser failed: ${res.status} ${res.statusText}`,
      );
    }
    return this.getUser(id);
  }

  async deleteUser(id: string): Promise<void> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 404) {
      throw new NotFoundException(`Keycloak user ${id} not found`);
    }
    if (!res.ok) {
      throw new BadGatewayException(
        `Keycloak deleteUser failed: ${res.status} ${res.statusText}`,
      );
    }
  }

  /** PUT /users/{id}/execute-actions-email with the list of actions. */
  async sendExecuteActionsEmail(
    id: string,
    actions: Array<'UPDATE_PASSWORD' | 'VERIFY_EMAIL' | 'UPDATE_PROFILE'>,
  ): Promise<void> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(
      this.adminUrl(`/users/${encodeURIComponent(id)}/execute-actions-email`),
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(actions),
        signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const text = await res.text();
      // Keycloak returns 500 ("Failed to send execute actions email")
      // when the realm has no smtpServer configured. We sync that on
      // boot via onModuleInit, but a partial / failed sync (e.g.
      // service-account missing manage-realm) leaves us here. The
      // caller (admin-users.controller) maps this to a clear 502 so
      // the admin UI can surface the real fix.
      const isLikelySmtpMissing =
        res.status === 500 && /send.*email/i.test(text);
      const hint = isLikelySmtpMissing
        ? ' (likely cause: Keycloak realm has no smtpServer configured. ' +
          'Set SMTP_HOST/SMTP_PORT/SMTP_FROM in portal-api env so the ' +
          'realm sync on boot can populate it, and ensure the admin ' +
          'service-account client has the manage-realm role.)'
        : '';
      throw new BadGatewayException(
        `Keycloak execute-actions-email failed: ${res.status} ${res.statusText} :: ${text}${hint}`,
      );
    }
  }

  /**
   * Give a realm that has no password rules the standard ones: 12 to 128
   * characters, not the username, not the email. Runs at start-up so
   * installs made before the realm template carried the rules get them on
   * upgrade.
   *
   * It never overwrites: a realm that already has any rule is left alone,
   * and so is a realm where this ran once (or was opted out) before, so an
   * operator who removes the rules on purpose keeps it that way. Existing
   * passwords keep working; the rules apply when one is set or changed.
   * Returns true when the realm was changed.
   */
  async ensurePasswordPolicy(): Promise<boolean> {
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const res = await keycloakFetch(this.adminUrl(''), { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS) });
    if (!res.ok) throw new BadGatewayException(`Could not read the realm (${res.status}).`);
    const realm = (await res.json()) as {
      passwordPolicy?: string | null;
      attributes?: Record<string, string>;
    };
    if ((realm.passwordPolicy ?? '').trim() !== '') return false;
    const attrs = realm.attributes ?? {};
    if (attrs[PASSWORD_POLICY_MARK] !== undefined) return false;
    // Keycloak replaces the whole attribute map on a realm update, so every
    // attribute read above goes back with the mark added.
    const put = await keycloakFetch(this.adminUrl(''), {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      body: JSON.stringify({
        passwordPolicy: DEFAULT_PASSWORD_POLICY,
        attributes: { ...attrs, [PASSWORD_POLICY_MARK]: 'set' },
      }),
    });
    if (!put.ok) throw new BadGatewayException(`Could not set the password rules (${put.status}).`);
    this.logger.log(`Set password rules on realm '${this.realm}': ${DEFAULT_PASSWORD_POLICY}`);
    return true;
  }

  /**
   * PUT /admin/realms/{realm} with smtpServer drawn from SMTP_* env.
   * Called from onModuleInit so Keycloak's invite + forgot-password
   * flows share our SMTP relay and Matt only configures it once.
   *
   * Requires the admin service-account to have the realm-management
   * client role `manage-realm`. If it doesn't, Keycloak returns 403
   * and we log a warning telling the operator how to grant it.
   *
   * Returns the keys we set so callers / tests can introspect; today
   * only onModuleInit calls it.
   */
  async syncRealmSmtp(): Promise<Record<string, string>> {
    const cfg = await this.settings.getSmtpConfig();
    if (!cfg || !cfg.host) {
      throw new Error(
        'SMTP not configured. Save SMTP via /admin/notifications first.',
      );
    }
    // Keycloak's smtpServer is Map<String,String>: stringified booleans,
    // ports, etc. STARTTLS is the default for port 587 so we set
    // starttls=true and ssl=false there; ssl=true on 465.
    const smtpServer: Record<string, string> = {
      host: cfg.host,
      port: String(cfg.port),
      from: cfg.fromAddress,
      fromDisplayName: cfg.fromDisplayName,
      ssl: cfg.secure ? 'true' : 'false',
      starttls: cfg.secure ? 'false' : 'true',
      auth: cfg.user ? 'true' : 'false',
    };
    if (cfg.user) smtpServer.user = cfg.user;
    if (cfg.password) smtpServer.password = cfg.password;

    const token = await this.getAccessToken();
    // Keycloak's PUT on the realm endpoint accepts a partial body and
    // merges it into the existing RealmRepresentation, so we don't have
    // to GET-then-PUT. Sending only smtpServer keeps unrelated fields
    // (login flows, themes, etc) untouched.
    const res = await keycloakFetch(this.adminUrl(''), {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ smtpServer }),
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 403) {
        throw new Error(
          `Keycloak refused realm SMTP sync (403). Grant the admin ` +
            `service-account client the realm-management role ` +
            `'manage-realm' so portal-api can update smtpServer.`,
        );
      }
      throw new Error(
        `Keycloak realm SMTP sync failed: ${res.status} ${res.statusText} :: ${text}`,
      );
    }
    this.logger.log(
      `Synced SMTP config to Keycloak realm '${this.realm}' (host=${cfg.host} port=${cfg.port} secure=${cfg.secure})`,
    );
    return smtpServer;
  }

  /**
   * Ensure the admin service-account client has the realm-management
   * roles the portal's own admin screens call. Idempotent.
   *
   * `manage-realm` covers realm SMTP and authenticator required
   * actions. Identity providers are a separate pair of roles:
   * `view-identity-providers` and `manage-identity-providers`.
   * Keycloak does not treat either as a composite of `manage-realm`,
   * so stopping once `manage-realm` is present leaves the Sign-in
   * page with a 403.
   *
   * The grant only succeeds when this service account can already
   * assign roles (realm-admin, or manage-users plus the roles
   * themselves). A client that only has `manage-users` cannot add
   * these; deploy and restore grant them with the master admin.
   * A failure here is logged at bootstrap and does not stop the
   * process.
   */
  async ensureManageRealm(): Promise<void> {
    if (!this.isConfigured()) return;
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };

    // 1. Find the admin client by clientId env var, get its
    //    service-account user id.
    const clientId = this.adminClientId!;
    const clientsRes = await keycloakFetch(
      this.adminUrl(`/clients?clientId=${encodeURIComponent(clientId)}`),
      { headers },
    );
    if (!clientsRes.ok) {
      throw new Error(
        `Lookup of admin client '${clientId}' failed: ${clientsRes.status}`,
      );
    }
    const clients = (await clientsRes.json()) as Array<{ id: string }>;
    if (clients.length === 0) {
      throw new Error(
        `Admin client '${clientId}' not found in realm '${this.realm}'.`,
      );
    }
    const clientUuid = clients[0]!.id;
    const saRes = await keycloakFetch(
      this.adminUrl(`/clients/${clientUuid}/service-account-user`),
      { headers },
    );
    if (!saRes.ok) {
      throw new Error(
        `Service-account-user lookup failed: ${saRes.status} (the admin ` +
          `client must have 'Service accounts enabled' in Keycloak).`,
      );
    }
    const saUser = (await saRes.json()) as { id: string };

    // 2. Find the realm-management client (built into Keycloak).
    const rmRes = await keycloakFetch(
      this.adminUrl(`/clients?clientId=realm-management`),
      { headers },
    );
    if (!rmRes.ok) {
      throw new Error(`realm-management lookup failed: ${rmRes.status}`);
    }
    const rmClients = (await rmRes.json()) as Array<{ id: string }>;
    if (rmClients.length === 0) {
      throw new Error('Built-in realm-management client missing.');
    }
    const rmClientUuid = rmClients[0]!.id;

    const required = [
      'manage-realm',
      'view-identity-providers',
      'manage-identity-providers',
    ];
    const existingRes = await keycloakFetch(
      this.adminUrl(
        `/users/${saUser.id}/role-mappings/clients/${rmClientUuid}`,
      ),
      { headers },
    );
    if (!existingRes.ok) {
      throw new Error(
        `Existing role-mappings lookup failed: ${existingRes.status}`,
      );
    }
    const existing = (await existingRes.json()) as Array<{ name: string }>;
    const missing = required.filter(
      (name) => !existing.some((role) => role.name === name),
    );
    if (missing.length === 0) return;

    const roles: Array<{ id: string; name: string }> = [];
    for (const name of missing) {
      const roleRes = await keycloakFetch(
        this.adminUrl(`/clients/${rmClientUuid}/roles/${name}`),
        { headers },
      );
      if (!roleRes.ok) {
        throw new Error(`${name} role lookup failed: ${roleRes.status}`);
      }
      roles.push((await roleRes.json()) as { id: string; name: string });
    }
    const grantRes = await keycloakFetch(
      this.adminUrl(
        `/users/${saUser.id}/role-mappings/clients/${rmClientUuid}`,
      ),
      {
        method: 'POST',
        headers,
        body: JSON.stringify(roles),
      },
    );
    if (!grantRes.ok) {
      const text = await grantRes.text();
      throw new Error(
        `Could not grant ${missing.join(', ')}: ${grantRes.status} :: ${text}. ` +
          `Keycloak will not let this service account assign roles it does not ` +
          `already hold. Grant them from the Keycloak admin console, or let ` +
          `deploy.sh do it with the master admin.`,
      );
    }
    // The token used above was minted before the grant, so it does
    // not carry the new roles. Drop it so the next admin call mints
    // a fresh one.
    this.tokenCache = null;
    this.logger.log(
      `Granted ${missing.join(', ')} to admin service-account '${clientId}' on realm '${this.realm}'.`,
    );
  }

  /**
   * Replace an open loopback redirect on the qgis-plugin client.
   * Reads the client, edits redirectUris, and writes the same
   * representation back. Users, credentials, and other clients are
   * left as they are. A missing client is ignored so a realm that
   * does not ship the plugin still boots.
   *
   * The service account normally has no manage-clients role, and it
   * should not get one only for this: deploy.sh and restore-golden.sh
   * make the same change with the master admin. A 403 therefore means
   * "not this process's job" and is skipped with one log line, not
   * reported as a failure on every boot.
   */
  async ensureQgisRedirects(): Promise<void> {
    if (!this.isConfigured()) return;
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const listRes = await keycloakFetch(
      this.adminUrl(`/clients?clientId=qgis-plugin`),
      { headers },
    );
    const notAllowed = (status: number): boolean => {
      if (status !== 403) return false;
      this.logger.log(
        'Not checking the qgis-plugin redirect URIs: the admin service account ' +
          'cannot manage clients. deploy.sh reconciles them with the master admin.',
      );
      return true;
    };
    if (notAllowed(listRes.status)) return;
    if (!listRes.ok) {
      throw new Error(`qgis-plugin lookup failed: ${listRes.status}`);
    }
    const clients = (await listRes.json()) as Array<{ id: string }>;
    if (clients.length === 0) return;
    const id = clients[0]!.id;
    const getRes = await keycloakFetch(this.adminUrl(`/clients/${id}`), { headers });
    if (notAllowed(getRes.status)) return;
    if (!getRes.ok) {
      throw new Error(`qgis-plugin read failed: ${getRes.status}`);
    }
    const client = (await getRes.json()) as {
      redirectUris?: string[];
    };
    if (!qgisRedirectsChanged(client.redirectUris)) return;
    client.redirectUris = qgisRedirectUris(client.redirectUris);
    const putRes = await keycloakFetch(this.adminUrl(`/clients/${id}`), {
      method: 'PUT',
      headers,
      body: JSON.stringify(client),
    });
    if (notAllowed(putRes.status)) {
      await putRes.body?.cancel();
      return;
    }
    if (!putRes.ok) {
      const text = await putRes.text();
      throw new Error(`qgis-plugin update failed: ${putRes.status} :: ${text}`);
    }
    this.logger.log(
      `Updated qgis-plugin redirect URIs on realm '${this.realm}'.`,
    );
  }

  /** The addresses, of those given, that the web client does not yet list. */
  async webClientMissingHosts(origins: string[]): Promise<string[]> {
    const token = await this.getClientEditToken();
    const headers = { authorization: `Bearer ${token}` };
    const clientId = process.env.KEYCLOAK_WEB_CLIENT_ID ?? 'portal-web';
    const listRes = await keycloakFetch(
      this.adminUrl(`/clients?clientId=${encodeURIComponent(clientId)}`),
      { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS) },
    );
    if (!listRes.ok) {
      throw new BadGatewayException(`Keycloak client lookup failed: ${listRes.status}`);
    }
    const id = ((await listRes.json()) as Array<{ id: string }>)[0]?.id;
    if (!id) throw new BadGatewayException(`Keycloak has no client named ${clientId}`);
    const getRes = await keycloakFetch(this.adminUrl(`/clients/${id}`), {
      headers,
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
    });
    if (!getRes.ok) {
      throw new BadGatewayException(`Keycloak client read failed: ${getRes.status}`);
    }
    const client = (await getRes.json()) as { redirectUris?: string[]; webOrigins?: string[] };
    const redirects = new Set(client.redirectUris ?? []);
    const webOrigins = new Set(client.webOrigins ?? []);
    return origins.filter((o) => !redirects.has(`${o}/*`) || !webOrigins.has(o));
  }

  /**
   * Make sure the web client accepts sign-in on `https://<host>/*`:
   * adds the address to the client's redirect URIs and web origins when
   * it is not there. Changes nothing else, and does nothing when the
   * address is already listed, so it is safe to repeat. Unlike
   * ensureQgisRedirects a refusal is an error: the caller is setting up
   * an organization and must not call it done.
   */
  async ensureWebClientHost(origin: string): Promise<void> {
    await this.ensureWebClientHosts([origin]);
  }

  /** Like ensureWebClientHost for several addresses, in one read and one write. */
  async ensureWebClientHosts(origins: string[]): Promise<void> {
    const token = await this.getClientEditToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const clientId = process.env.KEYCLOAK_WEB_CLIENT_ID ?? 'portal-web';
    const listRes = await keycloakFetch(
      this.adminUrl(`/clients?clientId=${encodeURIComponent(clientId)}`),
      { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS), },
    );
    if (!listRes.ok) {
      throw new BadGatewayException(`Keycloak client lookup failed: ${listRes.status}`);
    }
    const clients = (await listRes.json()) as Array<{ id: string }>;
    const id = clients[0]?.id;
    if (!id) {
      throw new BadGatewayException(`Keycloak has no client named ${clientId}`);
    }
    const getRes = await keycloakFetch(this.adminUrl(`/clients/${id}`), { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS), });
    if (!getRes.ok) {
      throw new BadGatewayException(`Keycloak client read failed: ${getRes.status}`);
    }
    const client = (await getRes.json()) as {
      redirectUris?: string[];
      webOrigins?: string[];
    };
    const redirectUris = client.redirectUris ?? [];
    const webOrigins = client.webOrigins ?? [];
    const newRedirects = origins.map((o) => `${o}/*`).filter((r) => !redirectUris.includes(r));
    const newOrigins = origins.filter((o) => !webOrigins.includes(o));
    if (newRedirects.length === 0 && newOrigins.length === 0) return;
    client.redirectUris = [...redirectUris, ...newRedirects];
    client.webOrigins = [...webOrigins, ...newOrigins];
    const putRes = await keycloakFetch(this.adminUrl(`/clients/${id}`), {
      method: 'PUT',
      headers,
      body: JSON.stringify(client),
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
    });
    if (!putRes.ok) {
      await putRes.text();
      throw new BadGatewayException(
        `Keycloak client update failed: ${putRes.status} (the provisioning account needs to edit the web client)`,
      );
    }
  }

  /**
   * Identity providers configured on the realm. Secrets are not
   * returned. `domain` is the optional email domain this portal
   * stored on the provider so the sign-in page can hint it.
   */
  async listIdentityProviders(): Promise<
    Array<{ alias: string; displayName: string; enabled: boolean; domain: string | null; anyTenant: string | null; microsoft: boolean; providerId: string }>
  > {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl('/identity-provider/instances'), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      this.logger.error(
        `Listing identity providers failed: ${res.status}. The admin ` +
          `service account needs realm-management view-identity-providers ` +
          `and manage-identity-providers.`,
      );
      throw new BadGatewayException('Could not load sign-in settings.');
    }
    const rows = (await res.json()) as Array<{
      alias?: string;
      displayName?: string;
      enabled?: boolean;
      providerId?: string;
      config?: Record<string, string>;
    }>;
    return rows
      .filter((row) => typeof row.alias === 'string' && row.alias.length > 0)
      .map((row) => ({
        alias: row.alias!,
        providerId: row.providerId ?? 'oidc',
        displayName: row.displayName || row.alias!,
        enabled: row.enabled !== false,
        domain: row.config?.gratisDomain?.trim() || null,
        anyTenant: anyTenantNamed(row.config?.authorizationUrl, row.config?.tokenUrl),
        microsoft: microsoftTenantOf(row.config?.tokenUrl) !== null || microsoftTenantOf(row.config?.authorizationUrl) !== null,
      }));
  }

  /** Which organization one sign-in method belongs to, as far as Keycloak can tell. */
  async providerOwner(alias: string): Promise<ProviderOwner> {
    try {
      const token = await this.getAccessToken();
      const m = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(alias)}/mappers`), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      });
      if (!m.ok) return { state: 'unknown' };
      const mappers: unknown = await m.json();
      if (!Array.isArray(mappers)) return { state: 'unknown' };
      const org = (mappers as Array<{ config?: Record<string, string> } | null>).find((x) => x?.config?.attribute === 'org');
      if (!org) return { state: 'none' };
      const slug = org.config?.['attribute.value'];
      return typeof slug === 'string' && slug.trim() !== '' ? { state: 'bound', slug: slug.trim() } : { state: 'unknown' };
    } catch {
      return { state: 'unknown' };
    }
  }

  /**
   * Every sign-in method with the addresses Keycloak calls for it, for the
   * scheduled address re-check.
   */
  async listProviderAddresses(): Promise<
    Array<{ alias: string; enabled: boolean; urls: string[]; owner: ProviderOwner }>
  > {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const res = await keycloakFetch(this.adminUrl('/identity-provider/instances'), {
      headers,
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
    });
    if (!res.ok) throw new BadGatewayException(`Could not read the sign-in methods (${res.status}).`);
    const rows = (await res.json()) as Array<{
      alias?: string;
      enabled?: boolean;
      config?: Record<string, string>;
    }>;
    const keys = ['authorizationUrl', 'tokenUrl', 'jwksUrl', 'userInfoUrl', 'logoutUrl'];
    const out: Array<{ alias: string; enabled: boolean; urls: string[]; owner: ProviderOwner }> = [];
    for (const row of rows) {
      if (typeof row.alias !== 'string' || row.alias.length === 0) continue;
      // The organization a method belongs to is the one its "org" mapper
      // assigns. Anything but a clear answer is "unknown", never "none".
      let owner: ProviderOwner = { state: 'unknown' };
      try {
        const m = await keycloakFetch(
          this.adminUrl(`/identity-provider/instances/${encodeURIComponent(row.alias)}/mappers`),
          { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS) },
        );
        if (m.ok) {
          const mappers: unknown = await m.json();
          if (Array.isArray(mappers)) {
            const org = (mappers as Array<{ config?: Record<string, string> } | null>).find(
              (x) => x?.config?.attribute === 'org',
            );
            if (!org) owner = { state: 'none' };
            else {
              const slug = org.config?.['attribute.value'];
              if (typeof slug === 'string' && slug.trim() !== '') owner = { state: 'bound', slug: slug.trim() };
            }
          }
        }
      } catch {
        owner = { state: 'unknown' };
      }
      out.push({
        alias: row.alias,
        enabled: row.enabled !== false,
        urls: keys.map((k) => row.config?.[k]?.trim() ?? '').filter(Boolean),
        owner,
      });
    }
    return out;
  }

  /** Turn one sign-in method off, leaving the rest of it as it is. */
  async disableIdentityProvider(alias: string): Promise<void> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = this.adminUrl(`/identity-provider/instances/${encodeURIComponent(alias)}`);
    const got = await keycloakFetch(url, { headers, signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS) });
    if (!got.ok) throw new BadGatewayException(`Could not read the sign-in method (${got.status}).`);
    const rep = (await got.json()) as Record<string, unknown>;
    const put = await keycloakFetch(url, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(KEYCLOAK_CALL_TIMEOUT_MS),
      body: JSON.stringify({ ...rep, enabled: false }),
    });
    if (!put.ok) throw new BadGatewayException(`Could not turn off the sign-in method (${put.status}).`);
  }

  /**
   * Add one OpenID Connect sign-in method. New accounts receive the
   * caller's organization and the viewer role, so a first login can
   * enter the portal without an invite. The client secret is sent
   * to Keycloak and not stored in the portal database.
   */
  async createOidcProvider(input: {
    alias: string;
    displayName: string;
    clientId: string;
    clientSecret: string;
    authorizationUrl: string;
    tokenUrl: string;
    orgSlug: string;
    domain: string | null;
    /** Role a first-time sign-in gets; viewer when omitted. */
    defaultRole?: 'viewer' | 'contributor';
  }): Promise<void> {
    assertSpecificMicrosoftTenant(input.authorizationUrl, input.tokenUrl);
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const config: Record<string, string> = {
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      authorizationUrl: input.authorizationUrl,
      tokenUrl: input.tokenUrl,
      defaultScope: 'openid email profile',
      syncMode: 'IMPORT',
    };
    if (input.domain) config.gratisDomain = input.domain;
    // Tells the sign-in page which button to draw (see idpThemeKind).
    const kind = idpThemeKind(input.authorizationUrl);
    if (kind) config[THEME_KIND_KEY] = kind;
    const created = await keycloakFetch(this.adminUrl('/identity-provider/instances'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        alias: input.alias,
        displayName: input.displayName,
        providerId: 'oidc',
        enabled: true,
        trustEmail: true,
        storeToken: false,
        firstBrokerLoginFlowAlias: 'first broker login',
        config,
      }),
    });
    if (!created.ok) {
      const text = await created.text();
      this.logger.warn(`Adding sign-in method ${input.alias} failed: ${created.status} ${text.slice(0, 300)}`);
      throw new BadGatewayException(
        created.status === 409
          ? 'A sign-in method with that short name already exists.'
          : `Could not add the sign-in method (${created.status}).`,
      );
    }
    try {
      await this.addHardcodedMapper(input.alias, headers, 'org', input.orgSlug);
      await this.addHardcodedMapper(input.alias, headers, 'org_role', input.defaultRole ?? 'viewer');
    } catch (e) {
      // A method without its organization mapper would sign people in with no
      // organization, and a retry would find the short name taken. Remove it.
      const gone = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(input.alias)}`), {
        method: 'DELETE',
        headers,
      }).catch(() => null);
      if (!gone || !gone.ok) {
        this.logger.error(`Could not remove the half-created sign-in method ${input.alias}.`);
        throw new BadGatewayException(
          'The method was added but could not be finished. Remove it from the list and add it again.',
        );
      }
      throw e;
    }
  }

  /**
   * Keycloak's own reading of a SAML metadata file. Creates nothing. The file goes up as an upload, never as an
   * address, so the only fetch is ours (with the address checks) and Keycloak is never asked to call out.
   */
  async importSamlMetadata(xml: string): Promise<Record<string, string>> {
    const token = await this.getAccessToken();
    const form = new FormData();
    form.append('providerId', 'saml');
    form.append('file', new Blob([xml], { type: 'application/xml' }), 'metadata.xml');
    const res = await keycloakFetch(this.adminUrl('/identity-provider/import-config'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      this.logger.warn(`Reading SAML metadata failed: ${res.status}`);
      // Only a 400 says the metadata itself could not be read. A refused login, a restart or an error on the sign-in
      // server's side is ours, never the provider's, so it must not look like refused metadata.
      if (res.status === 400) throw new BadRequestException('The provider\'s metadata could not be read as SAML metadata.');
      throw new BadGatewayException(`The sign-in server could not read the metadata just now (${res.status}). Try again in a few minutes.`);
    }
    const config = (await res.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(config)) if (typeof v === 'string') out[k] = v;
    return out;
  }

  /**
   * Add a SAML sign-in method from metadata. The settings in `enforcedSamlSettings` are applied over whatever the
   * metadata said, then read back from Keycloak; a method that does not read back as safe is removed and the
   * call fails, so a half-safe method never stays.
   */
  async createSamlProvider(input: {
    alias: string;
    displayName: string;
    metadataXml: string;
    preset: SamlPreset;
    orgSlug: string;
    domain: string | null;
    defaultRole?: 'viewer' | 'contributor';
    /** Identify people by this attribute instead of the NameID (chosen once, when the method is added). */
    identifyAttribute?: string | null;
  }): Promise<{ warnings: string[]; certificates: Array<{ fingerprint: string; notAfter: string }>; entityId: string }> {
    assertSafeMetadataText(input.metadataXml);
    const imported = await this.importSamlMetadata(input.metadataXml);
    const checked = checkImportedSaml(imported);
    imported.signingCertificate = checked.keptB64.join(',');
    const config: Record<string, string> = {
      ...imported,
      ...enforcedSamlSettings(input.preset, imported.idpEntityId!, input.identifyAttribute ?? null),
      syncMode: 'IMPORT',
    };
    delete config.metadataDescriptorUrl;
    if (input.domain) config.gratisDomain = input.domain;
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const created = await keycloakFetch(this.adminUrl('/identity-provider/instances'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        alias: input.alias,
        displayName: input.displayName,
        providerId: 'saml',
        enabled: true,
        trustEmail: true,
        storeToken: false,
        firstBrokerLoginFlowAlias: 'first broker login',
        config,
      }),
    });
    if (!created.ok) {
      const text = await created.text();
      this.logger.warn(`Adding SAML sign-in method ${input.alias} failed: ${created.status} ${text.slice(0, 300)}`);
      throw new BadGatewayException(
        created.status === 409
          ? 'A sign-in method with that short name already exists.'
          : `Could not add the sign-in method (${created.status}).`,
      );
    }
    const remove = async (): Promise<boolean> => {
      const gone = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(input.alias)}`), {
        method: 'DELETE',
        headers,
      }).catch(() => null);
      return gone !== null && gone.ok;
    };
    try {
      await this.addHardcodedMapper(input.alias, headers, 'org', input.orgSlug);
      await this.addHardcodedMapper(input.alias, headers, 'org_role', input.defaultRole ?? 'viewer');
      await this.addSamlAttributeMappers(input.alias, headers, input.preset);
      const back = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(input.alias)}`), { headers });
      if (!back.ok) throw new BadGatewayException(`Could not read the sign-in method back (${back.status}).`);
      const row = (await back.json()) as { providerId?: string; config?: Record<string, string> };
      const problems = samlSafetyProblems(row.config ?? {}, imported.idpEntityId, input.preset, input.identifyAttribute ?? null);
      if (row.providerId !== 'saml') problems.push('it was not saved as a SAML method');
      if (problems.length > 0) {
        this.logger.error(`SAML method ${input.alias} did not read back as safe: ${problems.join('; ')}`);
        throw new BadGatewayException(
          'The method could not be saved safely, so it was not added. Nothing was changed. Check the provider\'s metadata and try again.',
        );
      }
    } catch (e) {
      if (!(await remove())) {
        this.logger.error(`Could not remove the half-created SAML method ${input.alias}.`);
        throw new BadGatewayException('The method was added but could not be finished. Remove it from the list and add it again.');
      }
      throw e;
    }
    return {
      entityId: imported.idpEntityId!,
      warnings: checked.warnings,
      certificates: checked.certificates.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter.toISOString() })),
    };
  }

  /**
   * Read new metadata for a method that already exists and run the same checks as for a new one. Changes nothing.
   */
  async inspectSamlMetadata(xml: string): Promise<{
    imported: Record<string, string>;
    entityId: string;
    warnings: string[];
    certificates: Array<{ fingerprint: string; notAfter: string }>;
    facts: SamlFacts;
    digest: string;
  }> {
    assertSafeMetadataText(xml);
    const imported = await this.importSamlMetadata(xml);
    const checked = checkImportedSaml(imported);
    imported.signingCertificate = checked.keptB64.join(',');
    const facts = samlFactsOf(imported);
    return {
      imported,
      entityId: imported.idpEntityId!,
      warnings: checked.warnings,
      certificates: checked.certificates.map((c) => ({ fingerprint: c.fingerprint, notAfter: c.notAfter.toISOString() })),
      facts,
      digest: samlFactsDigest(facts),
    };
  }

  /**
   * Put new provider metadata on an existing SAML method. The method keeps its name, its mappers, its people and
   * its links; only the provider's own settings change (sign-on address, signing certificates, entity ID). The
   * enforced settings are applied over the new metadata and read back, and the old settings are put back when
   * they do not read back as safe, so a half-safe method never stays.
   */
  async replaceSamlMetadata(input: {
    alias: string;
    imported?: Record<string, string>;
    preset: SamlPreset;
    identifyAttribute?: string | null;
    /**
     * Change only the signing certificates: the current settings are read here, and the change is refused when the
     * certificates are not the ones the caller saw (another admin, or the daily pass, changed the method meanwhile).
     */
    certificatesOnly?: { expected: string; next: string };
  }): Promise<{ undo: () => Promise<boolean> }> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = this.adminUrl(`/identity-provider/instances/${encodeURIComponent(input.alias)}`);
    const got = await keycloakFetch(url, { headers });
    if (got.status === 404) throw new NotFoundException('That SAML sign-in method does not exist.');
    if (!got.ok) throw new BadGatewayException(`Could not read the sign-in method (${got.status}).`);
    const before = (await got.json()) as { providerId?: string; config?: Record<string, string> };
    if (before.providerId !== 'saml') throw new NotFoundException('That SAML sign-in method does not exist.');
    let imported = input.imported ?? {};
    if (input.certificatesOnly) {
      if ((before.config?.signingCertificate ?? '') !== input.certificatesOnly.expected) {
        throw new ConflictException('This method was changed while you were looking. Reload the page and check it again.');
      }
      imported = { ...(before.config ?? {}), signingCertificate: input.certificatesOnly.next };
    }
    // The provider's own settings are replaced as a set: only what the portal and the admin set is carried over.
    const kept: Record<string, string> = {};
    for (const k of SAML_KEPT_KEYS) if (before.config?.[k] !== undefined) kept[k] = before.config[k]!;
    const next: Record<string, string> = {
      ...kept,
      ...imported,
      ...enforcedSamlSettings(input.preset, imported.idpEntityId!, input.identifyAttribute ?? null),
      syncMode: before.config?.syncMode ?? 'IMPORT',
    };
    delete next.metadataDescriptorUrl;
    const put = async (body: unknown): Promise<boolean> => {
      const r = await keycloakFetch(url, { method: 'PUT', headers, body: JSON.stringify(body) }).catch(() => null);
      return r !== null && r.ok;
    };
    if (!(await put({ ...before, config: next }))) {
      throw new BadGatewayException('The new metadata could not be saved. Nothing was changed.');
    }
    const restore = async (): Promise<never> => {
      if (!(await put(before))) {
        this.logger.error(`Could not put the old settings of SAML method ${input.alias} back.`);
        throw new BadGatewayException(
          'The new metadata could not be saved safely, and the old settings could not be put back. Check this method now, or remove it and add it again.',
        );
      }
      throw new BadGatewayException('The new metadata could not be saved safely. The old settings were put back and nothing was changed.');
    };
    const back = await keycloakFetch(url, { headers }).catch(() => null);
    if (back === null || !back.ok) return restore();
    const row = (await back.json()) as { providerId?: string; config?: Record<string, string> };
    const problems = samlSafetyProblems(row.config ?? {}, imported.idpEntityId, input.preset, input.identifyAttribute ?? null);
    if (row.providerId !== 'saml') problems.push('it was not saved as a SAML method');
    if (problems.length > 0) {
      this.logger.error(`SAML method ${input.alias} did not read back as safe after new metadata: ${problems.join('; ')}`);
      return restore();
    }
    return { undo: () => put(before) };
  }

  /**
   * The time on Keycloak's own clock: the issue time of a token it has just issued, plus one second so a sign-in made in
   * the same second still counts as older. Sign-in times in tokens come from this clock, so a cut made on the portal's
   * would drift by the difference. Throws when no fresh token can be had; the caller must show that, not use its own clock.
   */
  async serverTime(): Promise<Date> {
    this.tokenCache = null;
    const token = await this.getAccessToken();
    const part = token.split('.')[1];
    let iat = Number.NaN;
    try {
      iat = Number((JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as { iat?: unknown }).iat);
    } catch {
      // Falls through to the error below.
    }
    if (!Number.isFinite(iat) || iat <= 0) throw new BadGatewayException('Keycloak\'s clock could not be read.');
    return new Date((iat + 1) * 1000);
  }

  /**
   * The Keycloak ids of everyone linked to one sign-in method, all of them, a page at a time. Includes people who
   * signed in through the method and never opened the portal.
   */
  async linkedUserIds(alias: string, onPage?: () => Promise<void>): Promise<string[]> {
    const ids: string[] = [];
    const PAGE = 100;
    for (let first = 0; first < 100_000; first += PAGE) {
      // The token is asked for on every page (from its cache while it lives), so a long read outlives one token.
      const token = await this.getAccessToken();
      const res = await keycloakFetch(
        this.adminUrl(`/users?idpAlias=${encodeURIComponent(alias)}&first=${first}&max=${PAGE}&briefRepresentation=true`),
        { headers: { authorization: `Bearer ${token}` } },
      );
      if (!res.ok) throw new BadGatewayException(`Could not list the people linked to this method (${res.status}).`);
      const rows = (await res.json()) as Array<{ id?: string }>;
      for (const r of rows) if (r.id) ids.push(r.id);
      // After each page, so a caller reading a long list can show it is alive.
      if (onPage) await onPage();
      if (rows.length < PAGE) break;
    }
    return ids;
  }

  /** Brings the person's email and names across, and names the account by its email when there is one. */
  private async addSamlAttributeMappers(alias: string, headers: Record<string, string>, preset: SamlPreset): Promise<void> {
    const names = SAML_PRESET_ATTRIBUTES[preset];
    const base = `/identity-provider/instances/${encodeURIComponent(alias)}/mappers`;
    const rows: Array<{ name: string; mapper: string; config: Record<string, string> }> = [
      { name: 'email', mapper: 'saml-user-attribute-idp-mapper', config: { 'attribute.name': names.email, 'user.attribute': 'email', syncMode: 'INHERIT' } },
      { name: 'first_name', mapper: 'saml-user-attribute-idp-mapper', config: { 'attribute.name': names.firstName, 'user.attribute': 'firstName', syncMode: 'INHERIT' } },
      { name: 'last_name', mapper: 'saml-user-attribute-idp-mapper', config: { 'attribute.name': names.lastName, 'user.attribute': 'lastName', syncMode: 'INHERIT' } },
      // The account name is the email when the provider sends one. With no email the attribute importer does
      // nothing, and the name stays the persistent id, so a missing email never blocks a sign-in. The account
      // link is the persistent id either way.
      { name: 'username', mapper: 'saml-user-attribute-idp-mapper', config: { 'attribute.name': names.username, 'user.attribute': 'username', syncMode: 'INHERIT' } },
    ];
    for (const r of rows) {
      const res = await keycloakFetch(this.adminUrl(base), {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: r.name, identityProviderAlias: alias, identityProviderMapper: r.mapper, config: r.config }),
      });
      if (!res.ok) {
        throw new BadGatewayException(`The sign-in method was added, but the ${r.name} setting could not be made (${res.status}).`);
      }
    }
  }

  /** A SAML method's stored settings, or null when Keycloak has no SAML method under that name. */
  async readSamlMethod(alias: string): Promise<{ config: Record<string, string> } | null> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(alias)}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new BadGatewayException(`Could not read the sign-in method (${res.status}).`);
    const row = (await res.json()) as { providerId?: string; config?: Record<string, string> };
    return row.providerId === 'saml' ? { config: row.config ?? {} } : null;
  }

  /** What is wrong with a SAML method's stored settings, empty when fine. */
  async samlProblems(alias: string, expectedEntityId?: string): Promise<string[]> {
    const method = await this.readSamlMethod(alias);
    if (method === null) throw new NotFoundException('That sign-in method does not exist.');
    return samlSafetyProblems(method.config, expectedEntityId);
  }

  /**
   * One sign-in method with its settings, for the edit page. The client
   * secret is never returned: Keycloak answers with a mask, and `secretSet`
   * only says there is one.
   */
  async getOidcProvider(alias: string): Promise<{
    alias: string;
    displayName: string;
    enabled: boolean;
    domain: string | null;
    clientId: string;
    authorizationUrl: string;
    tokenUrl: string;
    defaultRole: 'viewer' | 'contributor';
    secretSet: boolean;
    /** The any-account tenant its addresses name, when they name one. */
    anyTenant: string | null;
  }> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const base = `/identity-provider/instances/${encodeURIComponent(alias)}`;
    const res = await keycloakFetch(this.adminUrl(base), { headers });
    if (res.status === 404) throw new NotFoundException('That sign-in method does not exist.');
    if (!res.ok) throw new BadGatewayException(`Could not read the sign-in method (${res.status}).`);
    const row = (await res.json()) as {
      alias?: string;
      displayName?: string;
      enabled?: boolean;
      config?: Record<string, string>;
    };
    const config = row.config ?? {};
    const mappers = await keycloakFetch(this.adminUrl(`${base}/mappers`), { headers });
    let defaultRole: 'viewer' | 'contributor' = 'viewer';
    if (mappers.ok) {
      const list = (await mappers.json()) as Array<{ name?: string; config?: Record<string, string> }>;
      const role = list.find((m) => m.name === 'org_role')?.config?.['attribute.value'];
      if (role === 'contributor') defaultRole = 'contributor';
    }
    return {
      alias,
      displayName: row.displayName || alias,
      enabled: row.enabled !== false,
      domain: config.gratisDomain?.trim() || null,
      clientId: config.clientId ?? '',
      authorizationUrl: config.authorizationUrl ?? '',
      tokenUrl: config.tokenUrl ?? '',
      defaultRole,
      secretSet: (config.clientSecret ?? '') !== '',
      anyTenant: anyTenantNamed(config.authorizationUrl, config.tokenUrl),
    };
  }

  /** The two calls to Microsoft a tenant move makes. A field so tests can stand in for the network. */
  microsoft = { readEndpoints: readMicrosoftEndpoints, assertSecret: assertMicrosoftSecretAccepted };

  /**
   * Change a sign-in method. Only the fields given change. A new client
   * secret replaces the old one; leaving it out keeps the stored one
   * (Keycloak keeps its secret when it is sent back masked). The alias
   * never changes: it is part of the redirect address and of every link.
   */
  async updateOidcProvider(
    alias: string,
    patch: {
      displayName?: string;
      clientId?: string;
      clientSecret?: string;
      authorizationUrl?: string;
      tokenUrl?: string;
      domain?: string | null;
      defaultRole?: 'viewer' | 'contributor';
    },
  ): Promise<{ identityChanged: boolean }> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const base = `/identity-provider/instances/${encodeURIComponent(alias)}`;
    const got = await keycloakFetch(this.adminUrl(base), { headers });
    if (got.status === 404) throw new NotFoundException('That sign-in method does not exist.');
    if (!got.ok) throw new BadGatewayException(`Could not read the sign-in method (${got.status}).`);
    const row = (await got.json()) as { displayName?: string; config?: Record<string, string> } & Record<string, unknown>;
    const original = structuredClone(row);
    const config = { ...(row.config ?? {}) };
    const before = {
      clientId: config.clientId,
      authorizationUrl: config.authorizationUrl,
      tokenUrl: config.tokenUrl,
    };
    const newSecret = patch.clientSecret !== undefined && patch.clientSecret !== '';
    if (patch.clientId !== undefined) config.clientId = patch.clientId;
    if (newSecret) config.clientSecret = patch.clientSecret!;
    if (patch.authorizationUrl !== undefined) config.authorizationUrl = patch.authorizationUrl;
    if (patch.tokenUrl !== undefined) config.tokenUrl = patch.tokenUrl;

    // Everything below is worked out and checked before anything is saved.
    // A Microsoft method has more than the two addresses that carry the tenant:
    // the issuer, the signing keys and the sign-out address. Moving it to
    // another tenant takes all of them from that tenant's own discovery
    // document (which also turns a domain name into the real tenant ID), so
    // no address is left pointing at the old tenant.
    const addressesGiven = patch.authorizationUrl !== undefined || patch.tokenUrl !== undefined;
    if (addressesGiven) {
      const askedTenant = microsoftTenantOf(config.authorizationUrl) ?? microsoftTenantOf(config.tokenUrl);
      const oldTenant = microsoftTenantOf(before.authorizationUrl);
      const changedAddress =
        config.authorizationUrl !== before.authorizationUrl || config.tokenUrl !== before.tokenUrl;
      if (changedAddress) assertSpecificMicrosoftTenant(config.authorizationUrl ?? '', config.tokenUrl ?? '');
      if (askedTenant !== null && oldTenant !== null && askedTenant !== oldTenant) {
        const found = await this.microsoft.readEndpoints(askedTenant);
        config.authorizationUrl = found.authorizationUrl;
        config.tokenUrl = found.tokenUrl;
        config.issuer = found.issuer;
        config.jwksUrl = found.jwksUrl;
        if (found.logoutUrl) config.logoutUrl = found.logoutUrl;
        else delete config.logoutUrl;
        // The tenant is the part of a Microsoft setup that decides who can sign
        // in, so the new secret is tried against the new token address first.
        const moved = found.tenantId !== oldTenant;
        if (moved) {
          if (!newSecret) {
            throw new BadRequestException(
              'Enter the client secret again to move the method to another tenant. The stored secret only works for the old one.',
            );
          }
          await this.microsoft.assertSecret(config.tokenUrl, config.clientId ?? '', config.clientSecret ?? '');
        }
      }
    }
    // Keycloak refuses to keep the stored secret when the client ID or the token
    // address changes (checked against 26.8.2): the secret is for that client at
    // that address. Worked out on the final values, after any tenant move.
    const movesSecret = config.clientId !== before.clientId || config.tokenUrl !== before.tokenUrl;
    if (movesSecret && !newSecret) {
      throw new BadRequestException(
        'Enter the client secret again to change the client ID or the token address. The stored secret only works for the old ones.',
      );
    }
    // Any change to who the method signs in as, or to the credential it uses, needs a
    // new test sign-in. The caller records it in the portal's own database.
    const identityChanged =
      newSecret ||
      config.clientId !== before.clientId ||
      config.authorizationUrl !== before.authorizationUrl ||
      config.tokenUrl !== before.tokenUrl;
    const kind = idpThemeKind(config.authorizationUrl);
    if (kind) config[THEME_KIND_KEY] = kind;
    else delete config[THEME_KIND_KEY];
    if (patch.domain !== undefined) {
      if (patch.domain) config.gratisDomain = patch.domain;
      else delete config.gratisDomain;
    }
    const put = await keycloakFetch(this.adminUrl(base), {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...row, displayName: patch.displayName ?? row.displayName, config }),
    });
    if (!put.ok) {
      this.logger.warn(`Saving sign-in method ${alias} failed: ${put.status} ${(await put.text()).slice(0, 300)}`);
      throw new BadGatewayException(`Could not save the sign-in method (${put.status}). Nothing was changed.`);
    }
    if (patch.defaultRole !== undefined) {
      try {
        const mappers = await keycloakFetch(this.adminUrl(`${base}/mappers`), { headers });
        if (!mappers.ok) throw new BadGatewayException(`Could not read the sign-in method (${mappers.status}).`);
        const list = (await mappers.json()) as Array<{ id?: string; name?: string } & Record<string, unknown>>;
        const existing = list.find((m) => m.name === 'org_role');
        if (existing?.id) {
          const cfg = { ...((existing.config as Record<string, string> | undefined) ?? {}), 'attribute.value': patch.defaultRole };
          const r = await keycloakFetch(this.adminUrl(`${base}/mappers/${existing.id}`), {
            method: 'PUT',
            headers,
            body: JSON.stringify({ ...existing, config: cfg }),
          });
          if (!r.ok) throw new BadGatewayException(`The role for new people could not be saved (${r.status}).`);
        } else {
          await this.addHardcodedMapper(alias, headers, 'org_role', patch.defaultRole);
        }
      } catch (e) {
        // Put the method back the way it was, so a save is all or nothing.
        const back = await keycloakFetch(this.adminUrl(base), { method: 'PUT', headers, body: JSON.stringify(original) }).catch(() => null);
        if (!back || !back.ok) {
          this.logger.error(`Could not undo a partly saved change to sign-in method ${alias}.`);
          throw new BadGatewayException(
            'Partly saved: the method was changed but the role for new people was not. Reload the page to see what is saved.',
          );
        }
        throw e;
      }
    }
    return { identityChanged };
  }

  /**
   * Make a sign-in method report the person's provider groups (#1032).
   * Safe to repeat: a mapper that copies the provider's groups claim onto
   * the Keycloak account on every sign-in, and two token claims on the
   * portal's own clients. The method the person came through is read from
   * the sign-in session (the broker records it as the session note
   * identity_provider), never from the account, so a password sign-in
   * carries no method and no mapping applies to it. The portal then maps
   * the groups to a role itself.
   */
  async ensureGroupClaim(alias: string, claim: string): Promise<void> {
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const base = `/identity-provider/instances/${encodeURIComponent(alias)}/mappers`;
    const listed = await keycloakFetch(this.adminUrl(base), { headers });
    if (listed.status === 404) throw new BadRequestException('That sign-in method does not exist.');
    if (!listed.ok) throw new BadGatewayException(`Could not read the sign-in method (${listed.status}).`);
    const existing = (await listed.json()) as Array<{ id?: string; name?: string }>;
    const groupsBody = {
      name: 'idp_groups',
      identityProviderAlias: alias,
      identityProviderMapper: 'oidc-user-attribute-idp-mapper',
      config: { claim, 'user.attribute': 'idp_groups', syncMode: 'FORCE' },
    };
    // Microsoft Entra leaves the groups out of the token when a person is in
    // too many of them, and says so in `_claim_names.groups`. Carry that
    // marker, so "no groups" and "too many to list" can be told apart.
    const overageBody = {
      name: 'idp_groups_overage',
      identityProviderAlias: alias,
      identityProviderMapper: 'oidc-user-attribute-idp-mapper',
      config: { claim: '_claim_names.groups', 'user.attribute': 'idp_groups_overage', syncMode: 'FORCE' },
    };
    for (const body of [groupsBody, overageBody]) {
      const row = existing.find((m) => m.name === body.name);
      const res = row?.id
        ? await keycloakFetch(this.adminUrl(`${base}/${row.id}`), {
            method: 'PUT',
            headers,
            body: JSON.stringify({ ...body, id: row.id }),
          })
        : await keycloakFetch(this.adminUrl(base), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          });
      if (!res.ok) {
        throw new BadGatewayException(`The groups claim could not be set up (${res.status}).`);
      }
    }
    for (const clientId of GROUP_CLAIM_CLIENTS) {
      await this.ensureClientClaim(clientId, 'idp_alias', false, headers);
      await this.ensureClientClaim(clientId, 'idp_groups', true, headers);
      await this.ensureClientClaim(clientId, 'idp_groups_overage', false, headers);
    }
  }

  /**
   * People with a sign-in here who have never signed in through the given
   * method (no linked identity). Checks up to `limit` accounts, skipping
   * service accounts and disabled ones. `checked` below the realm's size
   * means the answer is partial.
   */
  async unlinkedMembers(
    alias: string,
    limit = 500,
  ): Promise<{ unlinked: string[]; checked: number; partial: boolean }> {
    const serviceAccounts = await this.listServiceAccountUsernames();
    const token = await this.getAccessToken();
    const unlinked: string[] = [];
    let checked = 0;
    const PAGE = 100;
    for (let first = 0; first < limit; first += PAGE) {
      const page = await this.listUsers({ first, max: Math.min(PAGE, limit - first) });
      for (const u of page) {
        if (!u.enabled || serviceAccounts.has(u.username.toLowerCase())) continue;
        checked += 1;
        const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(u.id)}/federated-identity`), {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new BadGatewayException(`Could not read linked sign-ins (${res.status}).`);
        const links = (await res.json()) as Array<{ identityProvider?: string }>;
        if (!links.some((l) => l.identityProvider === alias)) unlinked.push(u.username);
      }
      if (page.length < PAGE) return { unlinked, checked, partial: false };
    }
    return { unlinked, checked, partial: true };
  }

  /**
   * Who is linked to a method, for the warning before it is removed. The number of linked people is exact (one call
   * to Keycloak's own count). Then up to `limit` of them are read to see who has no email address and who has no
   * password, because a person with a password can link their account again by typing it, and one with an email
   * address can use the email link. `partial` is true when more people are linked than were read.
   */
  async linkedMembers(
    alias: string,
    limit = 1000,
  ): Promise<{ linked: number; noEmail: number; noPassword: number; noEmailNoPassword: number; partial: boolean }> {
    const token = await this.getAccessToken();
    const cres = await keycloakFetch(this.adminUrl(`/users/count?idpAlias=${encodeURIComponent(alias)}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!cres.ok) throw new BadGatewayException(`Could not count linked sign-ins (${cres.status}).`);
    const linked = Number(await cres.json());
    if (!Number.isFinite(linked)) throw new BadGatewayException('Could not count linked sign-ins.');
    const serviceAccounts = await this.listServiceAccountUsernames();
    let noEmail = 0;
    let noPassword = 0;
    let noEmailNoPassword = 0;
    let read = 0;
    const PAGE = 100;
    for (let first = 0; first < Math.min(limit, linked); first += PAGE) {
      const page = await this.listUsers({ idpAlias: alias, first, max: Math.min(PAGE, limit - first) });
      const people = page.filter((u) => u.enabled !== false && !serviceAccounts.has(u.username.toLowerCase()));
      // Ten at a time, so a big list is not one request after another.
      for (let i = 0; i < people.length; i += 10) {
        await Promise.all(
          people.slice(i, i + 10).map(async (u) => {
            const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(u.id)}/credentials`), {
              headers: { authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new BadGatewayException(`Could not read sign-in details (${res.status}).`);
            const creds = (await res.json()) as Array<{ type?: string }>;
            const hasPassword = creds.some((c) => c.type === 'password');
            const hasEmail = Boolean(u.email && u.email.trim() !== '');
            if (!hasEmail) noEmail += 1;
            if (!hasPassword) noPassword += 1;
            if (!hasEmail && !hasPassword) noEmailNoPassword += 1;
          }),
        );
      }
      read += page.length;
      if (page.length < PAGE) break;
    }
    return { linked, noEmail, noPassword, noEmailNoPassword, partial: read < linked };
  }

  /** Whether the portal has outgoing mail set up, which Keycloak's email links need. */
  async mailConfigured(): Promise<boolean> {
    const cfg = await this.settings.getSmtpConfig();
    return Boolean(cfg && cfg.host);
  }

  /**
   * Whether a person's Keycloak account is already linked to a sign-in
   * method, so they can sign in through it even if the portal has not seen
   * them do so. Null when it could not be read.
   */
  async isLinkedToProvider(userId: string, alias: string): Promise<boolean | null> {
    try {
      const token = await this.getAccessToken();
      const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(userId)}/federated-identity`), {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const links = (await res.json()) as Array<{ identityProvider?: string }>;
      return links.some((l) => l.identityProvider === alias);
    } catch {
      return null;
    }
  }

  /**
   * Close the two ways to put a provider identity on someone else's
   * portal account, which would give a token that carries the required
   * method without the account's own provider sign-in:
   *   1. the account console's "linked accounts" (manage-account-links),
   *   2. the first-broker-login path that links a new provider identity
   *      to an existing user after typing that user's password.
   * It checks that Keycloak's account page is already off (the install step
   * removes manage-account-links from manage-account, and manage-account
   * from the realm's default role) and points the method at
   * a flow that only creates new users (it fails when the user already
   * exists). Safe to repeat. releaseAccountLinking() undoes it.
   */
  async setAccountLinking(alias: string): Promise<void> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    await this.assertAccountPageOff(headers);
    await this.ensureCreateOnlyFlow(headers);
    const url = this.adminUrl(`/identity-provider/instances/${encodeURIComponent(alias)}`);
    const got = await keycloakFetch(url, { headers });
    if (!got.ok) throw new BadGatewayException(`Could not read the sign-in method (${got.status}).`);
    const idp = (await got.json()) as Record<string, unknown>;
    if (idp.firstBrokerLoginFlowAlias === PROVIDER_ONLY_FLOW) return;
    const put = await keycloakFetch(url, { method: 'PUT', headers, body: JSON.stringify({ ...idp, firstBrokerLoginFlowAlias: PROVIDER_ONLY_FLOW }) });
    if (!put.ok) throw new BadGatewayException(`Could not update the sign-in method (${put.status}).`);
  }

  /**
   * Undo setAccountLinking for the whole realm, once: methods that are on the
   * create-only flow go back to the normal first-login flow. The account roles
   * are not touched: Keycloak's account page is switched off for everyone by
   * the install and upgrade step (infra/keycloak/reconcile-sign-in.py), which
   * this account has no right to undo. Safe to repeat.
   */
  async releaseAccountLinking(): Promise<void> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const list = await keycloakFetch(this.adminUrl('/identity-provider/instances'), { headers });
    if (!list.ok) throw new BadGatewayException(`Could not read the sign-in methods (${list.status}).`);
    const idps = (await list.json()) as Array<Record<string, unknown>>;
    const ours = idps.filter((i) => i.firstBrokerLoginFlowAlias === PROVIDER_ONLY_FLOW);
    for (const idp of ours) {
      const put = await keycloakFetch(this.adminUrl(`/identity-provider/instances/${encodeURIComponent(String(idp.alias))}`), {
        method: 'PUT',
        headers,
        body: JSON.stringify({ ...idp, firstBrokerLoginFlowAlias: 'first broker login' }),
      });
      if (!put.ok) throw new BadGatewayException(`Could not update the sign-in method (${put.status}).`);
    }
  }

  /**
   * Refuse to turn the requirement on while Keycloak's account page is still
   * available to everyone. With manage-account on the default role (or
   * manage-account-links on manage-account) a password session can link a
   * provider identity to its own account, which gets round the requirement.
   * This account cannot change those roles (it has no manage-clients on
   * purpose), so the install and upgrade step does it once. A failed read is
   * an error, never "all clear".
   */
  private async assertAccountPageOff(headers: Record<string, string>): Promise<void> {
    const found = await keycloakFetch(this.adminUrl('/clients?clientId=account'), { headers });
    if (!found.ok) throw new BadGatewayException(`Could not read the account client (${found.status}).`);
    const client = ((await found.json()) as Array<{ id?: string }>)[0];
    if (!client?.id) return;
    const links = await keycloakFetch(this.adminUrl(`/clients/${client.id}/roles/manage-account-links`), { headers });
    const manage = await keycloakFetch(this.adminUrl(`/clients/${client.id}/roles/manage-account`), { headers });
    if (!links.ok || !manage.ok) throw new BadGatewayException('Could not read the account roles.');
    const linksRole = (await links.json()) as { id?: string };
    const manageRole = (await manage.json()) as { id?: string };
    const realmRes = await keycloakFetch(this.adminUrl(''), { headers });
    if (!realmRes.ok) throw new BadGatewayException(`Could not read the realm (${realmRes.status}).`);
    const defaultId = ((await realmRes.json()) as { defaultRole?: { id?: string } }).defaultRole?.id;
    if (!defaultId) throw new BadGatewayException('Could not find the realm default role.');
    const holds = async (parentId: string | undefined, childId: string | undefined): Promise<boolean> => {
      if (!parentId || !childId) return false;
      const res = await keycloakFetch(this.adminUrl(`/roles-by-id/${parentId}/composites`), { headers });
      if (!res.ok) throw new BadGatewayException(`Could not read the account roles (${res.status}).`);
      return ((await res.json()) as Array<{ id?: string }>).some((r) => r.id === childId);
    };
    if ((await holds(manageRole.id, linksRole.id)) || (await holds(defaultId, manageRole.id))) {
      throw new ConflictException(
        "Keycloak's account page is still switched on, and with it a person could link another sign-in method " +
          'to their own account. The install has to switch it off once. Run ./infra/deploy.sh on the server ' +
          '(a NAS install does it when it restarts), then turn this on again.',
      );
    }
  }

  /**
   * Who holds the account roles directly or through a group, outside the
   * default role. They would keep the way round provider-only sign-in, so the
   * switch is refused until an admin takes the role away from them.
   */
  async accountRoleHolders(): Promise<{ users: string[]; groups: string[] }> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const found = await keycloakFetch(this.adminUrl('/clients?clientId=account'), { headers });
    if (!found.ok) throw new BadGatewayException(`Could not read the account client (${found.status}).`);
    const client = ((await found.json()) as Array<{ id?: string }>)[0];
    const users = new Set<string>();
    const groups = new Set<string>();
    if (!client?.id) return { users: [], groups: [] };
    for (const role of ['manage-account', 'manage-account-links']) {
      // A lookup that fails is an error, never "nobody holds it": the answer
      // decides whether the switch may be turned on.
      const u = await keycloakFetch(this.adminUrl(`/clients/${client.id}/roles/${role}/users?first=0&max=50`), { headers });
      if (!u.ok) throw new BadGatewayException(`Could not check who holds ${role} (${u.status}).`);
      for (const r of (await u.json()) as Array<{ username?: string }>) if (r.username) users.add(r.username);
      const g = await keycloakFetch(this.adminUrl(`/clients/${client.id}/roles/${role}/groups?first=0&max=50`), { headers });
      if (!g.ok) throw new BadGatewayException(`Could not check who holds ${role} (${g.status}).`);
      for (const r of (await g.json()) as Array<{ name?: string }>) if (r.name) groups.add(r.name);
    }
    return { users: [...users], groups: [...groups] };
  }

  /** A first-broker-login flow that creates a new user or fails, and never links. */
  private async ensureCreateOnlyFlow(headers: Record<string, string>): Promise<void> {
    const flowUrl = this.adminUrl(`/authentication/flows/${encodeURIComponent(PROVIDER_ONLY_FLOW)}`);
    const exists = await keycloakFetch(`${flowUrl}/executions`, { headers });
    if (exists.ok) return;
    const made = await keycloakFetch(this.adminUrl('/authentication/flows'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        alias: PROVIDER_ONLY_FLOW,
        description: 'Create a user for a new provider sign-in. Never links to an existing user.',
        providerId: 'basic-flow',
        topLevel: true,
        builtIn: false,
      }),
    });
    if (!made.ok && made.status !== 409) throw new BadGatewayException(`Could not create the sign-in flow (${made.status}).`);
    const add = await keycloakFetch(`${flowUrl}/executions/execution`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'idp-create-user-if-unique' }),
    });
    if (!add.ok) throw new BadGatewayException(`Could not set up the sign-in flow (${add.status}).`);
    const list = await keycloakFetch(`${flowUrl}/executions`, { headers });
    const rows = (await list.json()) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const put = await keycloakFetch(`${flowUrl}/executions`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ ...row, requirement: 'ALTERNATIVE' }),
      });
      if (!put.ok) throw new BadGatewayException(`Could not set up the sign-in flow (${put.status}).`);
    }
  }

  /**
   * Make every client's token say which sign-in method the person used
   * (`idp_alias`). Provider-only sign-in depends on it. Safe to repeat.
   * Tokens already issued do not change: people sign in again to get it.
   */
  async ensureAliasClaim(): Promise<void> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    for (const clientId of GROUP_CLAIM_CLIENTS) {
      await this.ensureClientClaim(clientId, 'idp_alias', false, headers);
    }
  }

  /** The sign-in clients whose tokens do not carry the sign-in method (`idp_alias`). A client the realm does not have is not listed. */
  async aliasClaimMissingClients(): Promise<string[]> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const missing: string[] = [];
    for (const clientId of GROUP_CLAIM_CLIENTS) {
      const found = await keycloakFetch(this.adminUrl(`/clients?clientId=${encodeURIComponent(clientId)}`), { headers });
      if (!found.ok) throw new BadGatewayException(`Could not read the ${clientId} client (${found.status}).`);
      const client = ((await found.json()) as Array<{ protocolMappers?: Array<{ config?: Record<string, string> }>; id?: string }>)[0];
      if (!client?.id) continue;
      const has = (client.protocolMappers ?? []).some(
        (m) => m.config?.['claim.name'] === 'idp_alias' && m.config?.['access.token.claim'] === 'true',
      );
      if (!has) missing.push(clientId);
    }
    return missing;
  }

  private async ensureClientClaim(
    clientId: string,
    attribute: string,
    multivalued: boolean,
    headers: Record<string, string>,
  ): Promise<void> {
    const found = await keycloakFetch(this.adminUrl(`/clients?clientId=${encodeURIComponent(clientId)}`), {
      headers,
    });
    if (!found.ok) throw new BadGatewayException(`Could not read the ${clientId} client (${found.status}).`);
    const clients = (await found.json()) as Array<{
      id?: string;
      protocolMappers?: Array<{
        id?: string;
        name?: string;
        protocolMapper?: string;
        config?: Record<string, string>;
      }>;
    }>;
    const client = clients[0];
    // A realm without this client has nothing to add the claim to.
    if (!client?.id) return;
    const body =
      attribute === 'idp_alias'
        ? {
            name: attribute,
            protocol: 'openid-connect',
            consentRequired: false,
            protocolMapper: 'oidc-usersessionmodel-note-mapper',
            config: {
              'user.session.note': 'identity_provider',
              'claim.name': 'idp_alias',
              'jsonType.label': 'String',
              'id.token.claim': 'true',
              'access.token.claim': 'true',
            },
          }
        : {
            name: attribute,
            protocol: 'openid-connect',
            consentRequired: false,
            protocolMapper: 'oidc-usermodel-attribute-mapper',
            config: {
              'user.attribute': attribute,
              'claim.name': attribute,
              'jsonType.label': 'String',
              multivalued: multivalued ? 'true' : 'false',
              'id.token.claim': 'true',
              'access.token.claim': 'true',
              'userinfo.token.claim': 'true',
            },
          };
    // A mapper of this name that is a different kind (made by hand, or by an older build) would put the wrong
    // thing in the token, so it is replaced, not trusted by its name.
    const have = client.protocolMappers?.find((m) => m.name === attribute);
    // It must also carry the settings the portal reads (claim name, source, token flags).
    if (
      have &&
      have.protocolMapper === body.protocolMapper &&
      Object.entries(body.config).every(([k, v]) => String(have.config?.[k] ?? '').toLowerCase() === v.toLowerCase())
    ) {
      return;
    }
    const replace = have?.id !== undefined;
    if (replace) {
      this.logger.warn(
        `Replacing the ${attribute} mapper on ${clientId}: it was ${have?.protocolMapper ?? 'an unknown kind'}, and this build needs ${body.protocolMapper}.`,
      );
    }
    const res = await keycloakFetch(
      this.adminUrl(
        replace
          ? `/clients/${client.id}/protocol-mappers/models/${have.id}`
          : `/clients/${client.id}/protocol-mappers/models`,
      ),
      {
        method: replace ? 'PUT' : 'POST',
        headers,
        body: JSON.stringify(replace ? { ...body, id: have.id } : body),
      },
    );
    if (res.status === 403) {
      // The portal's own Keycloak account has no manage-clients role on purpose.
      // The install and upgrade step adds these claims, so name it.
      throw new ConflictException(
        `The ${attribute} sign-in claim is missing on ${clientId}, and this account cannot add it. ` +
          'Run ./infra/deploy.sh on the server (a NAS install does it when it restarts), then try again.',
      );
    }
    if (!res.ok && res.status !== 409) {
      throw new BadGatewayException(`Could not add the ${attribute} claim to ${clientId} (${res.status}).`);
    }
  }

  /**
   * Which of these Keycloak users have a portal password. An account made
   * only through a provider has none, and once provider sign-in is required
   * there is no way to make one, so it cannot be the emergency account.
   */
  async usersWithPassword(ids: string[]): Promise<Set<string>> {
    const token = await this.getAccessToken();
    const headers = { authorization: `Bearer ${token}` };
    const have = new Set<string>();
    const check = async (id: string): Promise<void> => {
      const res = await keycloakFetch(this.adminUrl(`/users/${encodeURIComponent(id)}/credentials`), { headers });
      if (res.status === 404) return;
      if (!res.ok) throw new BadGatewayException(`Could not read sign-in credentials (${res.status}).`);
      const rows = (await res.json()) as Array<{ type?: string }>;
      if (rows.some((c) => c.type === 'password')) have.add(id);
    };
    // A few at a time, not one after another.
    const GROUP = 5;
    for (let i = 0; i < ids.length; i += GROUP) {
      await Promise.all(ids.slice(i, i + GROUP).map(check));
    }
    return have;
  }

  async deleteIdentityProvider(alias: string): Promise<void> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(
      this.adminUrl(`/identity-provider/instances/${encodeURIComponent(alias)}`),
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
    );
    if (!res.ok && res.status !== 404) {
      throw new BadGatewayException(
        `Could not remove the sign-in method (${res.status}).`,
      );
    }
  }

  /**
   * How long a phone or desktop-plugin sign-in (a Keycloak offline
   * session) stays valid. `idleDays` is the longest it may go unused;
   * `maxDays` is a hard limit from the first sign-in, 0 for none.
   * Keycloak's own defaults are 30 days idle and no maximum.
   */
  async getOfflineSessionLimits(): Promise<{ idleDays: number; maxDays: number }> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(''), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new BadGatewayException('Could not load sign-in settings.');
    }
    const realm = (await res.json()) as {
      offlineSessionIdleTimeout?: number;
      offlineSessionMaxLifespanEnabled?: boolean;
      offlineSessionMaxLifespan?: number;
    };
    const idle = realm.offlineSessionIdleTimeout ?? OFFLINE_IDLE_DEFAULT_DAYS * 86_400;
    const max = realm.offlineSessionMaxLifespanEnabled
      ? (realm.offlineSessionMaxLifespan ?? 0)
      : 0;
    return {
      idleDays: Math.max(1, Math.round(idle / 86_400)),
      maxDays: Math.max(0, Math.round(max / 86_400)),
    };
  }

  /**
   * Set the offline session limits. The realm endpoint merges a
   * partial body, so only these three fields change. Keycloak checks
   * the limits when a session is next refreshed, so a shorter value
   * also applies to sign-ins that already exist.
   */
  async setOfflineSessionLimits(idleDays: number, maxDays: number): Promise<void> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(''), {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        offlineSessionIdleTimeout: idleDays * 86_400,
        offlineSessionMaxLifespanEnabled: maxDays > 0,
        ...(maxDays > 0 ? { offlineSessionMaxLifespan: maxDays * 86_400 } : {}),
      }),
    });
    if (!res.ok) {
      throw new BadGatewayException(
        `Could not update the sign-in lifetime (${res.status}).`,
      );
    }
  }

  /** Whether CONFIGURE_TOTP is a default required action on the realm. */
  async getMfaRequired(): Promise<boolean> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl('/authentication/required-actions'), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      this.logger.error(
        `Reading required actions failed: ${res.status}. The admin ` +
          `service account needs realm-management manage-realm.`,
      );
      throw new BadGatewayException('Could not load sign-in settings.');
    }
    const rows = (await res.json()) as Array<{
      alias?: string;
      defaultAction?: boolean;
    }>;
    return rows.some(
      (row) => row.alias === 'CONFIGURE_TOTP' && row.defaultAction === true,
    );
  }

  /**
   * Turn the realm's "Forgot password" flow on or off. Provider-only
   * sign-in turns it off, so the sign-in page offers no way to set a
   * portal password. Keycloak accepts a partial realm body, so only this
   * field is sent.
   */
  async setResetPasswordAllowed(allowed: boolean): Promise<void> {
    const token = await this.getAccessToken();
    const res = await keycloakFetch(this.adminUrl(''), {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ resetPasswordAllowed: allowed }),
    });
    if (!res.ok) {
      throw new BadGatewayException(`Could not update the realm's password reset setting (${res.status}).`);
    }
  }

  async setMfaRequired(required: boolean): Promise<void> {
    const token = await this.getAccessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const list = await keycloakFetch(this.adminUrl('/authentication/required-actions'), {
      headers,
    });
    if (!list.ok) {
      throw new BadGatewayException('Could not read MFA settings.');
    }
    const rows = (await list.json()) as Array<Record<string, unknown>>;
    const current = rows.find((row) => row.alias === 'CONFIGURE_TOTP');
    const body = {
      ...(current ?? { alias: 'CONFIGURE_TOTP', name: 'Configure OTP', providerId: 'CONFIGURE_TOTP' }),
      alias: 'CONFIGURE_TOTP',
      enabled: true,
      defaultAction: required,
    };
    const updated = await keycloakFetch(
      this.adminUrl('/authentication/required-actions/CONFIGURE_TOTP'),
      { method: 'PUT', headers, body: JSON.stringify(body) },
    );
    if (!updated.ok) {
      throw new BadGatewayException(
        `Could not update MFA (${updated.status}).`,
      );
    }
    // A default action is only given to accounts created after it is
    // set. Existing accounts get the action directly, so the switch
    // means what the screen says: everyone sets up an authenticator
    // on their next sign-in. Turning it off takes the pending action
    // back off accounts that have not done it yet.
    await this.applyMfaToExistingUsers(required, headers);
  }

  /**
   * Add CONFIGURE_TOTP to every existing account that has no OTP
   * credential (required) or remove a still pending one (not
   * required). Service accounts are left alone: they never sign in
   * through the browser. Returns how many accounts were changed.
   */
  private async applyMfaToExistingUsers(
    required: boolean,
    headers: Record<string, string>,
  ): Promise<number> {
    const PAGE = 100;
    let changed = 0;
    for (let first = 0; ; first += PAGE) {
      const users = await this.listUsers({ first, max: PAGE });
      for (const u of users) {
        if (u.username.startsWith('service-account-')) continue;
        const actions = u.requiredActions ?? [];
        const pending = actions.includes('CONFIGURE_TOTP');
        let next: string[] | null = null;
        if (required && !pending) {
          const creds = await keycloakFetch(this.adminUrl(`/users/${u.id}/credentials`), {
            headers,
          });
          if (!creds.ok) {
            throw new BadGatewayException(
              `MFA was turned on, but existing accounts could not be checked (${creds.status}).`,
            );
          }
          const rows = (await creds.json()) as Array<{ type?: string }>;
          if (!rows.some((c) => c.type === 'otp')) {
            next = [...actions, 'CONFIGURE_TOTP'];
          }
        } else if (!required && pending) {
          next = actions.filter((a) => a !== 'CONFIGURE_TOTP');
        }
        if (!next) continue;
        // Keycloak's PUT only changes the fields present in the body.
        const res = await keycloakFetch(this.adminUrl(`/users/${u.id}`), {
          method: 'PUT',
          headers,
          body: JSON.stringify({ requiredActions: next }),
        });
        if (!res.ok && res.status !== 404) {
          throw new BadGatewayException(
            `MFA was changed, but account ${u.username} could not be updated (${res.status}).`,
          );
        }
        changed += 1;
      }
      if (users.length < PAGE) break;
    }
    return changed;
  }

  private async addHardcodedMapper(
    alias: string,
    headers: Record<string, string>,
    attribute: string,
    value: string,
    syncMode: 'INHERIT' | 'FORCE' = 'INHERIT',
  ): Promise<void> {
    const res = await keycloakFetch(
      this.adminUrl(
        `/identity-provider/instances/${encodeURIComponent(alias)}/mappers`,
      ),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: attribute,
          identityProviderAlias: alias,
          identityProviderMapper: 'hardcoded-attribute-idp-mapper',
          config: {
            attribute,
            'attribute.value': value,
            syncMode,
          },
        }),
      },
    );
    if (!res.ok) {
      throw new BadGatewayException(
        `The sign-in method was added, but the ${attribute} claim could not be set (${res.status}).`,
      );
    }
  }
}

/** Which organization a sign-in method belongs to, as far as Keycloak could tell. */
export type ProviderOwner = { state: 'bound'; slug: string } | { state: 'none' } | { state: 'unknown' };

/** Rules for portal passwords: length, and not the username or email. */
export const DEFAULT_PASSWORD_POLICY = 'length(12) and maxLength(128) and notUsername and notEmail';
/** Realm attribute: present once the rules were set (or opted out), so a removal stays removed. */
export const PASSWORD_POLICY_MARK = 'gratis.passwordPolicy';

/** Name of the first-broker-login flow provider-only sign-in switches to. */
const PROVIDER_ONLY_FLOW = 'gratis provider-only first login';
/** Realm attribute: which account roles the lock took off, so unlock puts back only those. */

/** Portal clients whose tokens carry org and org_role; the group claims join them. */
const GROUP_CLAIM_CLIENTS = ['portal-web', 'field-app', 'esri-desktop', 'qgis-plugin', 'arcgis-pro-addin'];

function combineName(
  firstName: string | undefined,
  lastName: string | undefined,
  username: string,
): string {
  const parts = [firstName, lastName].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  if (parts.length > 0) return parts.join(' ');
  return username;
}


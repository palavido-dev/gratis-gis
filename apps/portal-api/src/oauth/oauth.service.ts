// SPDX-License-Identifier: AGPL-3.0-or-later
import { timingSafeEqual } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';

import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { resolveOauthCtx } from './oauth-address.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ACCESS_TTL_S,
  CLIENT_CAP,
  CODE_TTL_S,
  PENDING_TTL_S,
  REFRESH_GRACE_S,
  REFRESH_TTL_S,
  SCOPE_CREATE,
  SCOPE_EDIT,
  SCOPE_READ,
  UNUSED_CLIENT_TTL_S,
  looksLikeChallenge,
  labelClient,
  looksLikeHandle,
  looksLikeVerifier,
  mcpResourceOf,
  mintAccessToken,
  mintHandle,
  mintRefreshToken,
  parseRedirectUri,
  parseScopes,
  redirectMatches,
  s256,
  sameResource,
  sha256Hex,
  validClientName,
} from './oauth-core.js';

/** Where a request landed: the org, the exact address, and that address's issuer. */
export type OauthCtx = {
  readonly orgId: string;
  readonly hostname: string;
  /** `https://<address>`, no trailing slash, no port unless the address has one. */
  readonly issuer: string;
};

/** An OAuth error answer (RFC 6749 section 5.2). */
export class OauthError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(`${code}: ${description}`);
  }
}

/**
 * Errors found before the redirect address is trusted. They are shown on
 * the portal's own page and never sent to a redirect address.
 */
export class OauthPageError extends Error {
  constructor(readonly code: 'assistants_disabled' | 'invalid_client' | 'invalid_redirect_uri' | 'expired') {
    super(code);
  }
}

export type TokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type RegisteredClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none';
  client_id_issued_at: number;
};

export type AuthorizeQuery = {
  client_id?: unknown;
  redirect_uri?: unknown;
  response_type?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  scope?: unknown;
  state?: unknown;
  resource?: unknown;
};

/** Who is behind an accepted access token. */
export type AccessPrincipal = {
  grantId: string;
  userId: string;
  orgId: string;
  clientId: string;
  scopes: string[];
};

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class OauthService {
  private readonly log = new Logger(OauthService.name);
  /** Replaceable clock, for tests. */
  now: () => Date = () => new Date();

  constructor(private readonly prisma: PrismaService) {}

  private inOrg<T>(ctx: OauthCtx, fn: () => Promise<T>): Promise<T> {
    return runAsOrg(ctx.orgId, fn);
  }

  /** Whether this org lets assistants connect. Off until an admin turns it on. */
  async enabled(ctx: OauthCtx): Promise<boolean> {
    return await this.inOrg(ctx, async () => {
      const org = await this.prisma.organization.findFirst({
        where: { id: ctx.orgId },
        select: { mcpEnabled: true },
      });
      return org?.mcpEnabled === true;
    });
  }

  /** Assistants may create new content in this org (separate from reading). */
  async createEnabled(ctx: OauthCtx): Promise<boolean> {
    return await this.inOrg(ctx, async () => await this.createEnabledIn(ctx));
  }

  private async createEnabledIn(ctx: OauthCtx): Promise<boolean> {
    const org = await this.prisma.organization.findFirst({
      where: { id: ctx.orgId },
      select: { mcpEnabled: true, assistantCreateEnabled: true },
    });
    return org?.mcpEnabled === true && org.assistantCreateEnabled === true;
  }

  /** Assistants may plan edits of existing data in this org (separate from reading and creating). */
  async editEnabled(ctx: OauthCtx): Promise<boolean> {
    return await this.inOrg(ctx, async () => await this.editEnabledIn(ctx));
  }

  private async editEnabledIn(ctx: OauthCtx): Promise<boolean> {
    const org = await this.prisma.organization.findFirst({
      where: { id: ctx.orgId },
      select: { mcpEnabled: true, assistantEditEnabled: true },
    });
    return org?.mcpEnabled === true && org.assistantEditEnabled === true;
  }

  // -------------------------------------------------------------------------
  // Registration (RFC 7591)

  async register(ctx: OauthCtx, body: Record<string, unknown>): Promise<RegisteredClient> {
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5) {
      throw new OauthError('invalid_redirect_uri', 'Give one to five redirect addresses.');
    }
    const clean: string[] = [];
    for (const u of uris) {
      if (parseRedirectUri(u) === null) {
        throw new OauthError(
          'invalid_redirect_uri',
          'A redirect address must be https, or http on localhost, with no fragment.',
        );
      }
      if (!clean.includes(u as string)) clean.push(u as string);
    }
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== 'none') {
      throw new OauthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method none) are supported.');
    }
    const grants = body.grant_types;
    if (grants !== undefined) {
      if (!Array.isArray(grants) || !grants.every((g) => g === 'authorization_code' || g === 'refresh_token')) {
        throw new OauthError('invalid_client_metadata', 'Supported grant types: authorization_code, refresh_token.');
      }
    }
    return await this.inOrg(ctx, async () => {
      await this.makeRoomForClient(ctx);
      const row = await this.prisma.oauthClient.create({
        data: { orgId: ctx.orgId, name: validClientName(body.client_name), redirectUris: clean },
      });
      return {
        client_id: row.id,
        client_name: row.name,
        redirect_uris: row.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
      };
    });
  }

  /**
   * Registered clients that never got a grant are the only ones ever
   * dropped: stale ones by age, the oldest when the org is at its cap
   * (so anonymous registrations cannot lock real connections out). A
   * client with a grant, live or revoked, stays.
   */
  private async makeRoomForClient(ctx: OauthCtx): Promise<void> {
    const cutoff = new Date(this.now().getTime() - UNUSED_CLIENT_TTL_S * 1000);
    await this.prisma.oauthClient.deleteMany({
      where: { orgId: ctx.orgId, createdAt: { lt: cutoff }, grants: { none: {} } },
    });
    const unused = await this.prisma.oauthClient.findMany({
      where: { orgId: ctx.orgId, grants: { none: {} } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const excess = unused.length - (CLIENT_CAP - 1);
    if (excess > 0) {
      await this.prisma.oauthClient.deleteMany({
        where: { orgId: ctx.orgId, id: { in: unused.slice(0, excess).map((c) => c.id) } },
      });
    }
  }

  // -------------------------------------------------------------------------
  // Authorization request

  /**
   * Check an authorization request and park it until the person answers.
   * A bad client or redirect address throws OauthPageError (never
   * redirected to). Anything else wrong in the request is an OauthError
   * the caller sends back to the (now trusted) redirect address.
   */
  async startAuthorize(
    ctx: OauthCtx,
    q: AuthorizeQuery,
  ): Promise<{ handle: string; redirectUri: string; state: string | undefined; clientName: string }> {
    if (!(await this.enabled(ctx))) throw new OauthPageError('assistants_disabled');
    return await this.inOrg(ctx, async () => {
      if (typeof q.client_id !== 'string' || !UUID.test(q.client_id)) throw new OauthPageError('invalid_client');
      const client = await this.prisma.oauthClient.findFirst({ where: { id: q.client_id, orgId: ctx.orgId } });
      if (!client) throw new OauthPageError('invalid_client');
      if (typeof q.redirect_uri !== 'string' || !redirectMatches(client.redirectUris, q.redirect_uri)) {
        throw new OauthPageError('invalid_redirect_uri');
      }
      const state = typeof q.state === 'string' && q.state.length <= 2000 ? q.state : undefined;
      const fail = (code: string, description: string): never => {
        throw Object.assign(new OauthError(code, description), { redirectUri: q.redirect_uri, state });
      };
      if (q.response_type !== 'code') fail('unsupported_response_type', 'Only response_type=code is supported.');
      if (q.code_challenge_method !== 'S256' || !looksLikeChallenge(q.code_challenge)) {
        fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
      }
      const scopes = parseScopes(q.scope);
      if (scopes === null) fail('invalid_scope', 'Only mcp:read, mcp:create and mcp:edit are available.');
      const mine = mcpResourceOf(ctx.issuer);
      if (q.resource !== undefined && (typeof q.resource !== 'string' || !sameResource(q.resource, mine))) {
        fail('invalid_target', 'resource must be the connector address of this portal.');
      }
      const handle = mintHandle();
      await this.prisma.oauthPending.create({
        data: {
          orgId: ctx.orgId,
          clientId: client.id,
          handleHash: handle.hash,
          redirectUri: q.redirect_uri,
          codeChallenge: q.code_challenge as string,
          resource: mine,
          scopes: scopes as string[],
          state: state ?? null,
          hostname: ctx.hostname,
          expiresAt: new Date(this.now().getTime() + PENDING_TTL_S * 1000),
        },
      });
      return { handle: handle.value, redirectUri: q.redirect_uri, state, clientName: client.name };
    });
  }

  /** What the consent page shows for a parked request, or null when it is gone, used, expired or for another address. */
  async describePending(ctx: OauthCtx, handle: unknown) {
    if (!looksLikeHandle(handle)) return null;
    return await this.inOrg(ctx, async () => {
      const row = await this.prisma.oauthPending.findFirst({
        where: {
          orgId: ctx.orgId,
          handleHash: sha256Hex(handle),
          hostname: ctx.hostname,
          usedAt: null,
          expiresAt: { gt: this.now() },
        },
        include: { client: true },
      });
      if (!row) return null;
      return {
        clientName: row.client.name,
        redirectUris: row.client.redirectUris,
        redirectUri: row.redirectUri,
        scopes: row.scopes,
        createAvailable: await this.createEnabledIn(ctx),
        editAvailable: await this.editEnabledIn(ctx),
      };
    });
  }

  /**
   * The person said yes. Burns the parked request (one use), makes the
   * grant for this person at this address and returns where to send the
   * browser, with the code, the state and `iss`.
   */
  async approve(
    ctx: OauthCtx,
    person: { id: string; orgId: string; orgRole: string },
    handle: unknown,
    scopes: readonly string[],
  ): Promise<{ redirect: string }> {
    if (person.orgId !== ctx.orgId || person.orgRole === 'guest') throw new OauthPageError('expired');
    if (!looksLikeHandle(handle)) throw new OauthPageError('expired');
    return await this.inOrg(ctx, async () => {
      if (!(await this.userIsLive(ctx, person.id))) throw new OauthPageError('expired');
      const burned = await this.prisma.oauthPending.updateMany({
        where: {
          orgId: ctx.orgId,
          handleHash: sha256Hex(handle),
          hostname: ctx.hostname,
          usedAt: null,
          expiresAt: { gt: this.now() },
        },
        data: { usedAt: this.now() },
      });
      if (burned.count !== 1) throw new OauthPageError('expired');
      const p = await this.prisma.oauthPending.findFirstOrThrow({
        where: { orgId: ctx.orgId, handleHash: sha256Hex(handle) },
      });
      const given = scopes.filter((s) => p.scopes.includes(s));
      // Creating needs the org switch as well as the person's yes; if the
      // org has turned it off since the page was shown, the grant is read only.
      if (given.includes(SCOPE_CREATE) && !(await this.createEnabledIn(ctx))) {
        given.splice(given.indexOf(SCOPE_CREATE), 1);
      }
      if (given.includes(SCOPE_EDIT) && !(await this.editEnabledIn(ctx))) {
        given.splice(given.indexOf(SCOPE_EDIT), 1);
      }
      if (!given.includes(SCOPE_READ)) given.unshift(SCOPE_READ);
      const grant = await this.prisma.oauthGrant.create({
        data: {
          orgId: ctx.orgId,
          userId: person.id,
          clientId: p.clientId,
          scopes: given,
          hostname: ctx.hostname,
        },
      });
      const code = mintHandle();
      await this.prisma.oauthCode.create({
        data: {
          orgId: ctx.orgId,
          grantId: grant.id,
          clientId: p.clientId,
          codeHash: code.hash,
          redirectUri: p.redirectUri,
          codeChallenge: p.codeChallenge,
          resource: p.resource,
          expiresAt: new Date(this.now().getTime() + CODE_TTL_S * 1000),
        },
      });
      return { redirect: this.redirectBack(ctx, p.redirectUri, { code: code.value }, p.state ?? undefined) };
    });
  }

  /** The person said no. */
  async deny(ctx: OauthCtx, handle: unknown): Promise<{ redirect: string }> {
    if (!looksLikeHandle(handle)) throw new OauthPageError('expired');
    return await this.inOrg(ctx, async () => {
      const burned = await this.prisma.oauthPending.updateMany({
        where: {
          orgId: ctx.orgId,
          handleHash: sha256Hex(handle),
          hostname: ctx.hostname,
          usedAt: null,
          expiresAt: { gt: this.now() },
        },
        data: { usedAt: this.now() },
      });
      if (burned.count !== 1) throw new OauthPageError('expired');
      const p = await this.prisma.oauthPending.findFirstOrThrow({
        where: { orgId: ctx.orgId, handleHash: sha256Hex(handle) },
      });
      return { redirect: this.redirectBack(ctx, p.redirectUri, { error: 'access_denied' }, p.state ?? undefined) };
    });
  }

  /** An authorization response always carries `iss` (RFC 9207), errors included. */
  redirectBack(ctx: OauthCtx, redirectUri: string, params: Record<string, string>, state: string | undefined): string {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (state !== undefined) url.searchParams.set('state', state);
    url.searchParams.set('iss', ctx.issuer);
    return url.toString();
  }

  // -------------------------------------------------------------------------
  // Token endpoint

  async token(ctx: OauthCtx, body: Record<string, unknown>): Promise<TokenResponse> {
    if (!(await this.enabled(ctx))) throw new OauthError('unauthorized_client', 'Assistant connections are turned off.', 400);
    if (body.grant_type === 'authorization_code') return await this.exchangeCode(ctx, body);
    if (body.grant_type === 'refresh_token') return await this.refresh(ctx, body);
    throw new OauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  private async requireClient(ctx: OauthCtx, clientId: unknown) {
    if (typeof clientId !== 'string' || !UUID.test(clientId)) throw new OauthError('invalid_client', 'Unknown client.', 401);
    const client = await this.prisma.oauthClient.findFirst({ where: { id: clientId, orgId: ctx.orgId } });
    if (!client) throw new OauthError('invalid_client', 'Unknown client.', 401);
    return client;
  }

  private async exchangeCode(ctx: OauthCtx, b: Record<string, unknown>): Promise<TokenResponse> {
    return await this.inOrg(ctx, async () => {
      const client = await this.requireClient(ctx, b.client_id);
      const bad = (): never => {
        throw new OauthError('invalid_grant', 'The code is not valid.');
      };
      if (!looksLikeHandle(b.code)) return bad();
      const row = await this.prisma.oauthCode.findFirst({
        where: { orgId: ctx.orgId, codeHash: sha256Hex(b.code) },
        include: { grant: true },
      });
      if (!row) return bad();
      if (row.usedAt !== null) {
        // A used code presented again: whoever holds tokens from it loses them.
        await this.revokeGrantRows(ctx, row.grantId);
        return bad();
      }
      const burned = await this.prisma.oauthCode.updateMany({
        where: { id: row.id, orgId: ctx.orgId, usedAt: null },
        data: { usedAt: this.now() },
      });
      if (burned.count !== 1) return bad();
      if (row.expiresAt.getTime() <= this.now().getTime()) return bad();
      if (row.clientId !== client.id) return bad();
      if (typeof b.redirect_uri !== 'string' || b.redirect_uri !== row.redirectUri) return bad();
      if (!looksLikeVerifier(b.code_verifier) || !same(s256(b.code_verifier), row.codeChallenge)) return bad();
      if (b.resource !== undefined && (typeof b.resource !== 'string' || !sameResource(b.resource, row.resource))) {
        throw new OauthError('invalid_target', 'resource does not match the authorization.');
      }
      if (row.grant.revokedAt !== null || row.grant.hostname !== ctx.hostname) return bad();
      if (!(await this.userIsLive(ctx, row.grant.userId))) return bad();
      return await this.issuePair(ctx, row.grant.id, row.grant.scopes, row.resource);
    });
  }

  private async refresh(ctx: OauthCtx, b: Record<string, unknown>): Promise<TokenResponse> {
    return await this.inOrg(ctx, async () => {
      const client = await this.requireClient(ctx, b.client_id);
      const bad = (): never => {
        throw new OauthError('invalid_grant', 'The refresh token is not valid.');
      };
      const presented = b.refresh_token;
      if (typeof presented !== 'string' || !/^ggr_[A-Za-z0-9_-]{43}$/.test(presented)) return bad();
      const row = await this.prisma.oauthToken.findFirst({
        where: { orgId: ctx.orgId, tokenHash: sha256Hex(presented), kind: 'refresh' },
        include: { grant: true },
      });
      if (!row) return bad();
      if (row.grant.clientId !== client.id) return bad();
      if (row.grant.revokedAt !== null || row.grant.hostname !== ctx.hostname) return bad();
      if (row.expiresAt.getTime() <= this.now().getTime()) return bad();
      if (!(await this.userIsLive(ctx, row.grant.userId))) return bad();
      if (b.resource !== undefined && (typeof b.resource !== 'string' || !sameResource(b.resource, row.resource))) {
        throw new OauthError('invalid_target', 'resource does not match the authorization.');
      }
      const now = this.now();
      let rotatedAt = row.rotatedAt;
      if (rotatedAt === null) {
        const won = await this.prisma.oauthToken.updateMany({
          where: { id: row.id, orgId: ctx.orgId, rotatedAt: null },
          data: { rotatedAt: now },
        });
        if (won.count !== 1) {
          // Lost a race with a parallel refresh of the same token: judge it by the grace rule.
          const again = await this.prisma.oauthToken.findFirst({ where: { id: row.id, orgId: ctx.orgId } });
          rotatedAt = again?.rotatedAt ?? now;
        } else {
          rotatedAt = null;
        }
      }
      if (rotatedAt !== null) {
        if (now.getTime() - rotatedAt.getTime() > REFRESH_GRACE_S * 1000) {
          // Used again after the grace window: treat as theft and end the grant.
          this.log.warn(`refresh token reuse after the grace window; revoking grant ${row.grantId}`);
          await this.revokeGrantRows(ctx, row.grantId);
          return bad();
        }
        // One replay is allowed (a response that never arrived). A second
        // presentation of the same rotated token is treated as theft.
        const replay = await this.prisma.oauthToken.updateMany({
          where: { id: row.id, orgId: ctx.orgId, replayedAt: null },
          data: { replayedAt: now },
        });
        if (replay.count !== 1) {
          this.log.warn(`rotated refresh token replayed more than once; revoking grant ${row.grantId}`);
          await this.revokeGrantRows(ctx, row.grantId);
          return bad();
        }
        // Only hashes are kept, so the pair issued to the first request cannot be replayed.
        // This one gets its own pair, both bounded by the same grant.
        this.log.warn(`refresh token presented again inside the grace window; grant ${row.grantId}`);
      }
      await this.prisma.oauthGrant.updateMany({
        where: { id: row.grantId, orgId: ctx.orgId },
        data: { lastUsedAt: now },
      });
      return await this.issuePair(ctx, row.grantId, row.grant.scopes, row.resource);
    });
  }

  private async issuePair(ctx: OauthCtx, grantId: string, scopes: string[], resource: string): Promise<TokenResponse> {
    const now = this.now().getTime();
    const access = mintAccessToken();
    const refresh = mintRefreshToken();
    await this.prisma.oauthToken.create({
      data: { orgId: ctx.orgId, grantId, kind: 'access', tokenHash: access.hash, resource, expiresAt: new Date(now + ACCESS_TTL_S * 1000) },
    });
    await this.prisma.oauthToken.create({
      data: { orgId: ctx.orgId, grantId, kind: 'refresh', tokenHash: refresh.hash, resource, expiresAt: new Date(now + REFRESH_TTL_S * 1000) },
    });
    return {
      access_token: access.token,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh.token,
      scope: scopes.join(' '),
    };
  }

  // -------------------------------------------------------------------------
  // Revocation (RFC 7009) and use

  /** Always succeeds from the caller's side; an unknown token is not an error. */
  async revokeToken(ctx: OauthCtx, presented: unknown): Promise<void> {
    if (typeof presented !== 'string' || presented.length > 200) return;
    await this.inOrg(ctx, async () => {
      const row = await this.prisma.oauthToken.findFirst({
        where: { orgId: ctx.orgId, tokenHash: sha256Hex(presented) },
      });
      if (row) await this.revokeGrantRows(ctx, row.grantId);
    });
  }

  /** End a grant: mark it revoked and drop its codes and tokens. Runs inside an org context. */
  async revokeGrantRows(ctx: OauthCtx, grantId: string): Promise<void> {
    await this.prisma.oauthGrant.updateMany({
      where: { id: grantId, orgId: ctx.orgId, revokedAt: null },
      data: { revokedAt: this.now() },
    });
    await this.prisma.oauthToken.deleteMany({ where: { grantId, orgId: ctx.orgId } });
    await this.prisma.oauthCode.deleteMany({ where: { grantId, orgId: ctx.orgId } });
  }

  /**
   * Who is behind an access token, at this address, or null. Every check
   * runs on every request: the token and its grant are live, the grant was
   * made at THIS address for THIS org, the token was issued for this
   * address's connector, and the person is still an enabled member.
   */
  async resolveAccess(ctx: OauthCtx, presented: string): Promise<AccessPrincipal | null> {
    if (!/^ggo_[A-Za-z0-9_-]{43}$/.test(presented)) return null;
    return await this.inOrg(ctx, async () => {
      const now = this.now();
      const row = await this.prisma.oauthToken.findFirst({
        where: { orgId: ctx.orgId, tokenHash: sha256Hex(presented), kind: 'access' },
        include: { grant: true },
      });
      if (!row) return null;
      const g = row.grant;
      if (row.expiresAt.getTime() <= now.getTime()) return null;
      if (g.revokedAt !== null) return null;
      if (g.orgId !== ctx.orgId || row.orgId !== ctx.orgId) return null;
      if (g.hostname !== ctx.hostname) return null;
      if (!sameResource(row.resource, mcpResourceOf(ctx.issuer))) return null;
      if (!(await this.userIsLive(ctx, g.userId))) return null;
      if (g.lastUsedAt === null || now.getTime() - g.lastUsedAt.getTime() > 60_000) {
        void this.prisma.oauthGrant
          .updateMany({ where: { id: g.id, orgId: ctx.orgId }, data: { lastUsedAt: now } })
          .catch(() => undefined);
      }
      return { grantId: g.id, userId: g.userId, orgId: g.orgId, clientId: g.clientId, scopes: g.scopes };
    });
  }

  /** The same live-member rule an API key holder gets. Guests never hold a grant. */
  private async userIsLive(ctx: OauthCtx, userId: string): Promise<boolean> {
    const u = await this.prisma.user.findFirst({
      where: { id: userId, orgId: ctx.orgId, deletedAt: null, disabledAt: null },
      select: { orgId: true, orgRole: true, autoDisableAt: true },
    });
    if (!u) return false;
    if (u.orgRole === 'guest') return false;
    if (u.autoDisableAt !== null && u.autoDisableAt.getTime() <= this.now().getTime() && u.orgRole !== 'admin') return false;
    return true;
  }

  // -------------------------------------------------------------------------
  // Where a request landed, and the lists and switches the settings pages use

  private soleOrgCache: { at: number; id: string | null } | undefined;

  private async soleOrg(): Promise<string | null> {
    const hit = this.soleOrgCache;
    if (hit && Date.now() - hit.at < 30_000) return hit.id;
    const rows = await runAsSystem(
      'oauth-single-org',
      async () => await this.prisma.organization.findMany({ select: { id: true }, take: 2 }),
    );
    const id = rows.length === 1 ? (rows[0]?.id ?? null) : null;
    this.soleOrgCache = { at: Date.now(), id };
    return id;
  }

  /** The org and exact address a request was sent to, or null when this address offers no connections. */
  async ctxFor(req: { headers?: Record<string, unknown> }): Promise<OauthCtx | null> {
    return await resolveOauthCtx(req, () => this.soleOrg());
  }

  /** The one connector address to paste into an assistant. */
  connectorUrl(ctx: OauthCtx): string {
    return mcpResourceOf(ctx.issuer);
  }

  async setEnabled(ctx: OauthCtx, on: boolean): Promise<void> {
    await this.inOrg(ctx, async () => {
      await this.prisma.organization.updateMany({ where: { id: ctx.orgId }, data: { mcpEnabled: on } });
      if (!on) {
        // Turning it off ends every connection now, not at the next refresh.
        const grants = await this.prisma.oauthGrant.findMany({ where: { orgId: ctx.orgId, revokedAt: null } });
        for (const g of grants) await this.revokeGrantRows(ctx, g.id);
      }
    });
  }

  async setCreateEnabled(ctx: OauthCtx, on: boolean): Promise<void> {
    await this.inOrg(ctx, async () => {
      await this.prisma.organization.updateMany({
        where: { id: ctx.orgId },
        data: { assistantCreateEnabled: on },
      });
    });
  }

  async setEditEnabled(ctx: OauthCtx, on: boolean): Promise<void> {
    await this.inOrg(ctx, async () => {
      await this.prisma.organization.updateMany({
        where: { id: ctx.orgId },
        data: { assistantEditEnabled: on },
      });
    });
  }

  /** Live connections at this org's address: one person's, or everyone's (admin). */
  async listConnections(ctx: OauthCtx, opts: { userId?: string }) {
    return await this.inOrg(ctx, async () => {
      const rows = await this.prisma.oauthGrant.findMany({
        where: { orgId: ctx.orgId, revokedAt: null, ...(opts.userId ? { userId: opts.userId } : {}) },
        include: { client: true },
        orderBy: { createdAt: 'desc' },
      });
      const people = opts.userId
        ? []
        : await this.prisma.user.findMany({
            where: { orgId: ctx.orgId, id: { in: rows.map((r) => r.userId) } },
            select: { id: true, username: true, fullName: true },
          });
      return rows.map((r) => {
        const label = labelClient(r.client.redirectUris);
        const who = people.find((u) => u.id === r.userId);
        return {
          id: r.id,
          clientName: label.known ?? r.client.name,
          verified: label.known !== null,
          redirectHosts: label.hosts,
          scopes: r.scopes,
          hostname: r.hostname,
          createdAt: r.createdAt,
          lastUsedAt: r.lastUsedAt,
          ...(who ? { person: who.fullName || who.username, personId: who.id } : {}),
        };
      });
    });
  }

  /** End one connection. A person may end their own; pass `anyone` for an admin. Returns whether one ended. */
  async endConnection(ctx: OauthCtx, grantId: string, who: { userId: string; anyone: boolean }): Promise<boolean> {
    if (!UUID.test(grantId)) return false;
    return await this.inOrg(ctx, async () => {
      const g = await this.prisma.oauthGrant.findFirst({
        where: { id: grantId, orgId: ctx.orgId, revokedAt: null },
      });
      if (!g || (!who.anyone && g.userId !== who.userId)) return false;
      await this.revokeGrantRows(ctx, g.id);
      return true;
    });
  }

  /** What the consent page shows, with the client's name only as the portal can vouch for it. */
  async consentView(ctx: OauthCtx, handle: unknown) {
    const p = await this.describePending(ctx, handle);
    if (p === null) return null;
    const label = labelClient(p.redirectUris);
    return {
      clientName: label.known ?? p.clientName,
      verified: label.known !== null,
      loopbackOnly: label.loopbackOnly,
      redirectHosts: label.hosts,
      scopes: p.scopes,
      /** The client asked to create content. */
      createRequested: p.scopes.includes(SCOPE_CREATE),
      /** The org allows it, so the page may offer the choice. */
      createAvailable: p.createAvailable,
      /** The client asked to plan edits of existing data. */
      editRequested: p.scopes.includes(SCOPE_EDIT),
      editAvailable: p.editAvailable,
    };
  }

  /** Housekeeping, run per org by the sweeper: drop what can no longer be used. */
  async sweep(ctx: OauthCtx): Promise<void> {
    await this.inOrg(ctx, async () => {
      const gone = new Date(this.now().getTime() - 3600_000);
      await this.prisma.oauthPending.deleteMany({ where: { orgId: ctx.orgId, expiresAt: { lt: gone } } });
      await this.prisma.oauthCode.deleteMany({ where: { orgId: ctx.orgId, expiresAt: { lt: gone } } });
      await this.prisma.oauthToken.deleteMany({ where: { orgId: ctx.orgId, expiresAt: { lt: gone } } });
      await this.prisma.oauthClient.deleteMany({
        where: {
          orgId: ctx.orgId,
          createdAt: { lt: new Date(this.now().getTime() - UNUSED_CLIENT_TTL_S * 1000) },
          grants: { none: {} },
        },
      });
    });
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './public.decorator.js';
import { OPERATOR_API_KEY } from '../common/operator-api.js';
import { isReadOnlySafeMethod, looksLikeApiKey } from './api-key-token.js';
import { ApiKeyService } from './api-key.service.js';
import { readOgcBasicKey } from '../ogc-services/ogc-http.js';
import { presentedEsriToken } from './esri-token.js';
import { EsriTokenService } from './esri-token.service.js';
import { looksLikePrintReadCredential } from './print-read-credential.js';
import { looksLikeMcpAccessToken, looksLikeMcpCallCredential } from './mcp-call-credential.js';
import { McpCallCredentialService } from './mcp-call-credential.service.js';
import { looksLikeAiCallCredential } from './ai-call-credential.js';
import { AiCallCredentialService } from './ai-call-credential.service.js';
import { ProviderEnforcementService } from './provider-enforce.service.js';
import {
  MCP_CAPABILITY_KEY,
  MCP_CREDENTIAL_KEY,
  MCP_READABLE_KEY,
  type McpCap,
} from './mcp-decorators.js';
import { PrintReadCredentialService } from './print-read-credential.service.js';
import { PRINT_READABLE_KEY, type PrintReadableRule } from './print-readable.decorator.js';
import { runAsSystem } from '../common/tenant-context.js';
import {
  currentHost,
  forwardedHost,
  hostRoutingEnabled,
  orgBaseUrl,
} from '../common/tenant-host.js';
import { LoginWithoutAddressException, NotAMemberHereException } from './auth-sync.service.js';
import { ACCEPTS_LOGIN_WITHOUT_MEMBERSHIP_KEY } from './login-only.decorator.js';
import { CustomSigninService, sessionCookieName } from '../custom-signin/custom-signin.service.js';
import { readCookie, sameHostOrigin, UNSAFE_METHODS } from '../custom-signin/cookies.js';
import { tenantScheme } from '../common/tenant-host.js';

/**
 * JWT auth guard with proper @Public() semantics.
 *
 * The naive shape (pre-fix) was: if the route is @Public, short-circuit
 * canActivate to true and skip the JWT strategy entirely. That breaks
 * any @Public route that branches on whether the caller is signed in
 * (e.g. storage.controller's getPrivateAsset, which returns a private
 * file to the owner but rejects anonymous reads of non-public items).
 * With the strategy skipped, `req.user` was always null even when the
 * client sent a valid Bearer token, so the controller always took the
 * anonymous branch -- the WV Parcel Viewer logo 403'd even for the
 * owning admin.
 *
 * Correct shape: run the strategy whenever an Authorization header is
 * present so `req.user` gets populated for authed callers; only allow
 * the request through with `req.user = null` when the route is @Public
 * AND no token was provided AND token validation failed for some
 * reason. Private routes keep their existing "no user = 401" semantics.
 */
/** The peer address of a connection made from this same machine. */
function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  private readonly logger = new Logger(JwtAuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly apiKeys: ApiKeyService,
    private readonly printRead: PrintReadCredentialService,
    @Optional() private readonly esriTokens?: EsriTokenService,
    @Optional() private readonly customSignin?: CustomSigninService,
    @Optional() private readonly mcpCall?: McpCallCredentialService,
    @Optional() private readonly aiCall?: AiCallCredentialService,
    @Optional() private readonly providerEnforce?: ProviderEnforcementService,
  ) {
    super();
  }

  override async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const allowed = await this.authenticate(ctx);
    if (allowed) {
      this.assertCallerBelongsToHost(ctx);
      await this.checkOwnerWithProvider(ctx);
    }
    return allowed;
  }

  /**
   * A person who got in with something other than a Keycloak bearer token (an API key, an Esri token, an assistant
   * or AI credential, a custom-address session) has not been through the provider account check, which the JWT
   * strategy runs. Apply it to the person who owns the credential. Does nothing unless the check is switched on.
   */
  private async checkOwnerWithProvider(ctx: ExecutionContext): Promise<void> {
    if (!this.providerEnforce) return;
    const req = ctx.switchToHttp().getRequest<{ user?: { id?: unknown; orgId?: unknown } | null; providerChecked?: boolean }>();
    const user = req.user;
    if (!user || req.providerChecked === true) return;
    if (typeof user.id !== 'string' || typeof user.orgId !== 'string' || user.id === '') return;
    await runAsSystem('auth-sync', () => this.providerEnforce!.enforceOwner({ userId: user.id as string, orgId: user.orgId as string }));
  }

  /**
   * On an install that routes by address, the person (or key, or
   * token) must belong to the org the address names. A credential of
   * another org is refused with 401, on every route and for every
   * kind of credential, a public route included: it is never quietly
   * treated as signed out. The answer carries the address the person
   * should use, which is their own org's.
   */
  private assertCallerBelongsToHost(ctx: ExecutionContext): void {
    const host = currentHost();
    if (host === undefined) return;
    const req = ctx.switchToHttp().getRequest<{ user?: { orgSlug?: unknown } | null }>();
    const user = req.user;
    if (user === null || user === undefined) return;
    if (user.orgSlug === host.slug) return;
    throw new UnauthorizedException({
      statusCode: 401,
      code: 'org_mismatch',
      message: 'You are signed in to a different organization.',
      hostOrg: host.slug,
      ...(typeof user.orgSlug === 'string' ? { signedInOrg: user.orgSlug } : {}),
      ...(typeof user.orgSlug === 'string' && hostRoutingEnabled()
        ? { signedInOrgUrl: orgBaseUrl(user.orgSlug) }
        : {}),
    });
  }

  private async authenticate(ctx: ExecutionContext): Promise<boolean> {
    // The operator interface has its own credential and its own guard.
    // Nothing here may read or reject the Authorization header there.
    const handlerClass = typeof ctx.getClass === 'function' ? ctx.getClass() : undefined;
    if (handlerClass && Reflect.getMetadata(OPERATOR_API_KEY, handlerClass) === true) {
      return true;
    }
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);

    // An org's own domain has exactly one kind of credential: the
    // session its own sign-in made. Everything else is refused below.
    // The assistant credentials are the one exception: each carries its own
    // address check (the connection, or the question, was made at this exact
    // name), and anywhere but their own routes they are refused below.
    if (currentHost()?.custom === true && !this.presentsAssistantCredential(ctx)) {
      return await this.authenticateCustomHost(ctx, isPublic === true);
    }

    // Esri clients (ArcGIS Pro, QGIS) sign in with a token from the
    // FeatureServer's generateToken, sent as `token` or in
    // X-Esri-Authorization. Only on the FeatureServer routes, which are
    // all @Public. The method gate below does not apply: a token from a
    // read-only key may POST a query, and the edit routes refuse it
    // themselves. A bad token reads as anonymous and is flagged, so the
    // route answers Esri's "invalid token" and the client signs in again.
    if (isPublic && this.esriTokens) {
      const req = ctx.switchToHttp().getRequest<{
        path?: string;
        query?: Record<string, unknown>;
        body?: unknown;
        headers?: Record<string, unknown>;
        user?: unknown;
        esriTokenInvalid?: boolean;
      }>();
      if (typeof req.path === 'string' && req.path.startsWith('/api/geoservices/')) {
        const token = presentedEsriToken(req);
        if (token !== undefined) {
          const tokens = this.esriTokens;
          try {
            req.user = await runAsSystem('auth-sync', () => tokens.resolve(token));
          } catch {
            req.user = null;
            req.esriTokenInvalid = true;
          }
          return true;
        }
      }
    }

    // #219: a personal API key arrives in the same Authorization
    // header as a JWT, so branch on the token's own scheme marker
    // before handing anything to passport (which would reject a
    // non-JWT outright). This runs ahead of the @Public shortcut so a
    // key-authenticated caller gets its real identity on public
    // routes too, matching what a Bearer JWT does there.
    // The WMS, WMTS and WFS routes also take the key as the Basic
    // password, which is all ArcGIS Pro and GDAL can send.
    const bearer = readBearer(ctx) ?? readBasicKeyOnOgcRoute(ctx);
    if (bearer !== null && looksLikeApiKey(bearer)) {
      let user: Awaited<ReturnType<ApiKeyService['resolve']>>;
      try {
        user = await runAsSystem('auth-sync', () => this.apiKeys.resolve(bearer));
      } catch (err) {
        // On a public route a bad key reads as anonymous, the same as
        // an expired or invalid JWT does there. A 401 here refused
        // data the caller could fetch with no header at all.
        if (isPublic && err instanceof UnauthorizedException) {
          ctx.switchToHttp().getRequest<{ user?: unknown }>().user = null;
          return true;
        }
        throw err;
      }
      if (user.apiKeyReadOnly === true) {
        const req = ctx.switchToHttp().getRequest<{ method?: string }>();
        if (!isReadOnlySafeMethod(req.method ?? 'GET')) {
          // A public write is open to anonymous callers, so a read-only
          // key may make it, as nobody.
          if (isPublic) {
            ctx.switchToHttp().getRequest<{ user?: unknown }>().user = null;
            return true;
          }
          throw new ForbiddenException(
            'This API key is read-only. Create a key without the read-only option to make changes.',
          );
        }
      }
      const req = ctx.switchToHttp().getRequest<{ user?: unknown }>();
      req.user = user;
      return true;
    }

    // The assistant endpoint's two credentials. The person's access token
    // (`ggo_`) is honored on exactly one route, /api/mcp, which checks it
    // itself; here it only passes through. Anywhere else it is refused,
    // public routes included, so a leaked token reaches nothing but the
    // read-only assistant endpoint. The per-call credential the tools
    // use is the reverse: honored only on @McpReadable() GET reads.
    if (bearer !== null && looksLikeMcpAccessToken(bearer)) {
      const onMcp = this.reflector.getAllAndOverride<boolean | undefined>(MCP_CREDENTIAL_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]);
      if (onMcp === true) {
        ctx.switchToHttp().getRequest<{ user?: unknown }>().user = null;
        return true;
      }
      throw new UnauthorizedException('This token only works with the assistant connector.');
    }
    if (bearer !== null && looksLikeMcpCallCredential(bearer)) {
      const req = ctx.switchToHttp().getRequest<{
        method?: string;
        headers?: Record<string, unknown>;
        socket?: { remoteAddress?: string };
        user?: unknown;
      }>();
      // Only this process makes these calls, over loopback. From anywhere
      // else the credential is refused outright, however well signed.
      if (!isLoopbackAddress(req.socket?.remoteAddress)) throw new UnauthorizedException();
      const routeAllowed =
        this.reflector.getAllAndOverride<boolean | undefined>(MCP_READABLE_KEY, [
          ctx.getHandler(),
          ctx.getClass(),
        ]) === true;
      const routeCap = this.reflector.getAllAndOverride<McpCap | undefined>(MCP_CAPABILITY_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]);
      if (!routeAllowed && routeCap === undefined && isPublic) {
        // A public route answers it as signed out, like a bad key.
        req.user = null;
        return true;
      }
      const mcpCall = this.mcpCall;
      if (!mcpCall) throw new UnauthorizedException();
      req.user = await runAsSystem('auth-sync', () =>
        mcpCall.resolve(bearer, {
          routeAllowed,
          routeCap,
          method: req.method ?? 'GET',
          host: currentHost()?.host ?? forwardedHost(req),
        }),
      );
      return true;
    }

    if (bearer !== null && looksLikeAiCallCredential(bearer)) {
      const req = ctx.switchToHttp().getRequest<{
        method?: string;
        headers?: Record<string, unknown>;
        socket?: { remoteAddress?: string };
        user?: unknown;
      }>();
      // The portal's own assistant, calling its read routes over loopback.
      // Refused from anywhere else, and on anything not marked readable.
      if (!isLoopbackAddress(req.socket?.remoteAddress)) throw new UnauthorizedException();
      const routeAllowed =
        this.reflector.getAllAndOverride<boolean | undefined>(MCP_READABLE_KEY, [
          ctx.getHandler(),
          ctx.getClass(),
        ]) === true;
      if (!routeAllowed && isPublic) {
        req.user = null;
        return true;
      }
      const aiCall = this.aiCall;
      if (!aiCall) throw new UnauthorizedException();
      req.user = await runAsSystem('auth-sync', () =>
        aiCall.resolve(bearer, {
          routeAllowed,
          method: req.method ?? 'GET',
          host: currentHost()?.host ?? forwardedHost(req),
        }),
      );
      return true;
    }

    // The server-side print's per-job credential. Unlike a JWT or a
    // key it has no fallback on any route: it works on a
    // @PrintReadable() read for an item it names, or it is refused.
    if (bearer !== null && looksLikePrintReadCredential(bearer)) {
      const req = ctx.switchToHttp().getRequest<{
        method?: string;
        path?: string;
        params?: Record<string, unknown>;
        query?: Record<string, unknown>;
        user?: unknown;
      }>();
      const rule = this.reflector.getAllAndOverride<PrintReadableRule | undefined>(
        PRINT_READABLE_KEY,
        [ctx.getHandler(), ctx.getClass()],
      );
      const routeAllowed =
        rule !== undefined && (rule.path === undefined || rule.path.test(req.path ?? ''));
      req.user = await runAsSystem('auth-sync', () =>
        this.printRead.resolve(bearer, {
          routeAllowed,
          allowedMethod: rule?.method ?? 'GET',
          method: req.method ?? 'GET',
          itemId: rule ? req.params?.[rule.idParam] : undefined,
          clip: req.query?.clip,
        }),
      );
      return true;
    }

    // Skip the strategy entirely for @Public routes with no Bearer
    // token. Avoids paying the JWKS fetch + DB upsert cost on every
    // anonymous hit to a public surface (e.g. landing-page items,
    // anon storage GETs on public-shared web-apps).
    if (isPublic) {
      const req = ctx.switchToHttp().getRequest<{
        headers?: { authorization?: string };
      }>();
      const hasBearer =
        typeof req.headers?.authorization === 'string' &&
        req.headers.authorization.toLowerCase().startsWith('bearer ');
      if (!hasBearer) return true;
    }
    // Wrap super.canActivate() so that the fully-synchronous failure
    // chain inside passport-jwt cannot crash the Node worker (#117).
    //
    // When passport-jwt's strategy.authenticate fails synchronously
    // (missing token, signature mismatch, hot JWKS cache), the call
    // chain strategy.fail -> passport.allFailed -> @nestjs/passport
    // inner callback -> our handleRequest runs in a single sync stack.
    // The throw at the top of that stack was escaping @nestjs/passport's
    // createPassportContext try/catch (Promise rejection went unhandled)
    // and surfacing as an uncaughtException that killed the worker.
    // Both prod replicas were crash-looping every 15-30 minutes.
    //
    // Awaiting inside an explicit try/catch attaches a rejection handler
    // in our own scope, so any error becomes a normal Nest HttpException
    // that the global exception filter turns into a 401 / 403 response.
    //
    // Guards run before TenantContextInterceptor, so nothing has set a
    // tenant context yet. Resolving who the caller is (the key lookup
    // above, the JWT strategy's user sync here) is not work for any one
    // org, so it runs as system work.
    try {
      const result = await runAsSystem('auth-sync', () => super.canActivate(ctx));
      return Boolean(result);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(
        `JWT auth chain threw a non-HttpException; rethrowing as 401: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new UnauthorizedException();
    }
  }

  /**
   * Requests at an org's own domain. Only the session cookie made by the
   * hand-off counts. A realm Bearer token, a personal API key, an Esri
   * token or the web app's own session cookie is answered with 401 (never
   * quietly treated as signed out), because nothing the identity provider
   * issued may be honored on a name the org controls. Unsafe methods must
   * come from a page of this exact host.
   */
  /**
   * An assistant credential, and nothing else beside it. Only the shape of
   * the bearer is checked here (the real check comes later), so any other
   * credential in the same request sends it down the custom-host branch,
   * which refuses it. Otherwise a made-up `ggo_` value could be used to
   * skip that branch while an Esri token signs the request in.
   */
  private presentsAssistantCredential(ctx: ExecutionContext): boolean {
    const b = readBearer(ctx);
    if (
      b === null ||
      !(looksLikeMcpAccessToken(b) || looksLikeMcpCallCredential(b) || looksLikeAiCallCredential(b))
    ) {
      return false;
    }
    const req = ctx.switchToHttp().getRequest<{
      headers?: Record<string, unknown>;
      query?: Record<string, unknown>;
      body?: unknown;
    }>();
    const cookie = req.headers?.['cookie'];
    return !(
      req.headers?.['x-esri-authorization'] !== undefined ||
      presentedEsriToken(req) !== undefined ||
      (typeof cookie === 'string' && /(?:^|[;\s])(?:__Secure-)?(?:next-auth|authjs)\./.test(cookie))
    );
  }

  private async authenticateCustomHost(ctx: ExecutionContext, isPublic: boolean): Promise<boolean> {
    const at = currentHost();
    const req = ctx.switchToHttp().getRequest<{
      method?: string;
      headers: Record<string, unknown>;
      query?: Record<string, unknown>;
      body?: unknown;
      user?: unknown;
    }>();
    const refuse = (code: string): never => {
      throw new UnauthorizedException({
        statusCode: 401,
        code,
        message: 'Sign in at this address again.',
      });
    };
    const cookieHeader = req.headers['cookie'];
    if (
      req.headers['authorization'] !== undefined ||
      req.headers['x-esri-authorization'] !== undefined ||
      presentedEsriToken(req) !== undefined ||
      (typeof cookieHeader === 'string' &&
        /(?:^|[;\s])(?:__Secure-)?(?:next-auth|authjs)\./.test(cookieHeader))
    ) {
      refuse('custom_host_credential_refused');
    }
    const token = readCookie(cookieHeader, sessionCookieName());
    if (token === undefined) {
      if (isPublic) {
        req.user = null;
        return true;
      }
      return refuse('custom_session_required');
    }
    if (UNSAFE_METHODS.has((req.method ?? 'GET').toUpperCase()) && at !== undefined) {
      if (!sameHostOrigin(req.headers, `${tenantScheme()}://${at.host}`))
        refuse('custom_origin_refused');
    }
    const user =
      at !== undefined && this.customSignin
        ? await runAsSystem('auth-sync', () => this.customSignin!.resolve(token, at.host, at.orgId))
        : null;
    if (user === null) {
      if (isPublic) {
        req.user = null;
        return true;
      }
      return refuse('custom_session_invalid');
    }
    req.user = user;
    return true;
  }

  /**
   * Decide whether a missing / invalid user is fatal. Passport calls
   * us with (err, user, info) after the strategy runs; we override so
   * @Public routes can fall through with `req.user = null` instead of
   * 401-ing. Private routes keep the standard "missing user is fatal"
   * contract.
   */
  override handleRequest<TUser = unknown>(
    err: unknown,
    user: TUser | false | null,
    info: unknown,
    ctx: ExecutionContext,
  ): TUser {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) {
      // A valid token: passport hands us a populated user. A bad
      // token (expired, wrong signature) or absent token: user is
      // false/null and we return null so the controller sees an
      // anonymous caller. Errors aren't surfaced because the route
      // explicitly opted into "I'll handle the no-auth case."
      // A login with no member row at this address is refused even here.
      if (err instanceof NotAMemberHereException) {
        // An invitation is accepted by a login that has no row yet: that
        // one route gets the verified claims and no principal.
        const accepts = this.reflector.getAllAndOverride<boolean>(
          ACCEPTS_LOGIN_WITHOUT_MEMBERSHIP_KEY,
          [ctx.getHandler(), ctx.getClass()],
        );
        if (accepts === true && err.claims !== undefined) {
          ctx.switchToHttp().getRequest<{ loginClaims?: unknown }>().loginClaims = err.claims;
          return null as TUser;
        }
        // No address names an organization (a probe, say): nothing to
        // be a member of, so the caller is simply signed out here.
        if (err instanceof LoginWithoutAddressException) return null as TUser;
        throw err;
      }
      if (err || !user) return null as TUser;
      return withJwtKind(user);
    }
    // Private route: existing strict behavior. Always throw an
    // HttpException so the canActivate try/catch above can pass it
    // straight through to Nest's exception filter. (Before #117 we
    // could throw a raw Error here; that path is preserved by the
    // canActivate fallback, but normalising to HttpException keeps
    // the response shape predictable.)
    if (err || !user) {
      if (err instanceof HttpException) throw err;
      throw new UnauthorizedException();
    }
    return withJwtKind(user);
  }
}

/**
 * Everything that reaches handleRequest came through the JWT strategy
 * (keys and the assistant, print and custom-host credentials are
 * resolved earlier and never get here). Say so on the principal, so code
 * that must only accept a person signed in the usual way can require
 * `authKind === 'jwt'` instead of treating a missing kind as acceptable.
 */
function withJwtKind<TUser>(user: TUser): TUser {
  if (typeof user !== 'object' || user === null) return user;
  const u = user as { authKind?: unknown };
  return u.authKind === undefined ? ({ ...user, authKind: 'jwt' } as TUser) : user;
}

/**
 * The raw credential from an `Authorization: Bearer <x>` header, or
 * null when the header is absent or not a bearer. Case-insensitive on
 * the scheme, matching the check the @Public shortcut already does.
 */
function readBearer(ctx: ExecutionContext): string | null {
  const req = ctx.switchToHttp().getRequest<{
    headers?: { authorization?: string };
  }>();
  const raw = req.headers?.authorization;
  if (typeof raw !== 'string') return null;
  if (!raw.toLowerCase().startsWith('bearer ')) return null;
  const value = raw.slice('bearer '.length).trim();
  return value.length > 0 ? value : null;
}

/** A personal API key sent as the Basic password, on the OGC service routes only. */
function readBasicKeyOnOgcRoute(ctx: ExecutionContext): string | null {
  const req = ctx.switchToHttp().getRequest<{
    path?: string;
    headers?: { authorization?: string };
  }>();
  return readOgcBasicKey(req.headers?.authorization, req.path);
}

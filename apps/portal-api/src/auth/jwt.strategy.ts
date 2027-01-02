// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { passportJwtSecret } from 'jwks-rsa';

import { AuthSyncService, type AuthUser } from './auth-sync.service.js';
import {
  addinAzpWarning,
  assertAllowedAzp,
  parseJwtAllowedAzp,
} from './jwt-allowed-azp.js';
import { allowedKeycloakIssuers } from './trusted-issuer.js';
import { ProviderEnforcementService } from './provider-enforce.service.js';
import { ProviderOnlyService } from './provider-only.service.js';
import { ProviderSignInService, realSignInTime } from './provider-sign-in.js';

/**
 * Validates Keycloak-issued JWTs against the realm's JWKS endpoint.
 * On success, upserts the local User row and returns the AuthUser object
 * that gets attached to `request.user` for the duration of the request.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  private readonly allowedAzp = parseJwtAllowedAzp();

  constructor(
    private readonly authSync: AuthSyncService,
    private readonly providerOnly: ProviderOnlyService,
    @Optional() private readonly providerEnforce?: ProviderEnforcementService,
    @Optional() private readonly providerSignIns?: ProviderSignInService,
  ) {
    const keycloakUrl = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(
      /\/$/,
      '',
    );
    // Server-side JWKS fetch. The issuer stays the public URL (that is
    // the `iss` claim). A LAN install reaches Keycloak on the docker
    // network so it does not have to hairpin through the published port.
    const jwksBase = (
      process.env.KEYCLOAK_INTERNAL_URL ?? keycloakUrl
    ).replace(/\/$/, '');
    const realm = process.env.KEYCLOAK_REALM ?? 'gratis-gis';
    const issuers = allowedKeycloakIssuers();
    const issuer =
      issuers.length === 0
        ? `${keycloakUrl}/realms/${realm}`
        : issuers.length === 1
          ? issuers[0]
          : issuers;

    const azpWarning = addinAzpWarning();
    if (azpWarning) new Logger(JwtStrategy.name).warn(azpWarning);

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      algorithms: ['RS256'],
      issuer,
      // Keycloak omits `aud` on access tokens by default; passport-jwt
      // audience checking would 401 every caller. We allowlist `azp`
      // in validate() instead (SEC-jwt-aud).
      audience: undefined,
      passReqToCallback: true,
      secretOrKeyProvider: passportJwtSecret({
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 10,
        jwksUri: `${jwksBase}/realms/${realm}/protocol/openid-connect/certs`,
      }),
    });
  }

  async validate(req: ProviderOnlyRequest, payload: KeycloakClaims): Promise<AuthUser> {
    assertAllowedAzp(payload.azp, this.allowedAzp);
    assertAccessTokenType(payload);
    assertIdentityClaims(payload);
    const user = await this.authSync.upsertFromClaims(payload);
    // When the org requires its identity provider, a token from any other
    // sign-in (a portal password) stops here, for every client alike.
    const via = typeof payload.idp_alias === 'string' ? payload.idp_alias : null;
    await this.providerOnly.enforce(user, via, req);
    // The time of the real sign-in (`auth_time`) and never the token's issue time, which moves
    // on every refresh. A token without it proves nothing about a method. Read here and nowhere else.
    const at = realSignInTime(payload);
    // When the provider account check is on, ask the provider whether the account is still on (see ProviderEnforcementService).
    const auth = req.headers?.authorization;
    const bearer = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
    await this.providerEnforce?.enforce({
      userId: user.id,
      orgId: user.orgId,
      keycloakId: payload.sub,
      alias: via,
      bearer,
      issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
      authTime: at ?? undefined,
    });
    // The guard needs to know this request already went through the provider check.
    (req as { providerChecked?: boolean }).providerChecked = true;
    // Past every check above, the provider check included: the portal accepted this sign-in through the method.
    void this.providerSignIns?.noteAccepted(user.orgId, via, at);
    return { ...user, signedInVia: via, signedInAt: at, signedInClient: typeof payload.azp === 'string' ? payload.azp : null, ...(req.headers?.['x-gratis-offline-replay'] === '1' ? { offlineReplay: true } : {}) };
  }
}

/** The parts of the request the provider-only check reads. */
export interface ProviderOnlyRequest {
  ip?: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
  headers?: Record<string, string | string[] | undefined> | undefined;
}

/**
 * Only an access token is a credential for this API. Keycloak marks its
 * access tokens `typ: Bearer`; an ID token (same key, same client) says
 * `ID`, a refresh token `Refresh`. ID tokens travel in more places (logout
 * links, browser history), so they must not work as a bearer token.
 */
export function assertAccessTokenType(payload: unknown): void {
  const typ = ((payload ?? {}) as Record<string, unknown>).typ;
  if (typeof typ !== 'string' || typ.toLowerCase() !== 'bearer') {
    throw new UnauthorizedException('Invalid token.');
  }
}

/**
 * Reject a token whose `sub` or `preferred_username` is missing, empty
 * or not a string. The user lookup filters on them, and Prisma treats
 * an undefined filter value as "no filter", so a payload without
 * `preferred_username` would match the first user in the table.
 */
export function assertIdentityClaims(payload: unknown): void {
  const p = (payload ?? {}) as Record<string, unknown>;
  for (const claim of ['sub', 'preferred_username'] as const) {
    const v = p[claim];
    if (typeof v !== 'string' || v.trim().length === 0) {
      throw new UnauthorizedException('Invalid token.');
    }
  }
}

/** The claim shape we expect from Keycloak. Extras are tolerated but ignored. */
export interface KeycloakClaims {
  sub: string;
  preferred_username: string;
  /**
   * Authorized party: the Keycloak client id that obtained the
   * token. Required by {@link assertAllowedAzp}.
   */
  azp?: string;
  // Email is optional because Keycloak users created without the
  // `email` profile attribute (or with the email scope unmapped)
  // omit it from the token entirely. AuthSyncService synthesizes a
  // local placeholder so the user upsert can never crash on a
  // missing email, which would otherwise 500 every authed request
  // from that account (#365).
  email?: string;
  /** Whether Keycloak verified the e-mail. Absent on older tokens. */
  email_verified?: boolean;
  name: string;
  org?: string;
  org_role?: 'guest' | 'viewer' | 'contributor' | 'admin';
  /** Keycloak's token type; an access token says `Bearer`. */
  typ?: string;
  /** When the access token was issued, in seconds. */
  iat?: number;
  /** When the person last really signed in (not a single sign-on renewal), in seconds. */
  auth_time?: number;
  /** Alias of the sign-in method the person came through (#1032). */
  idp_alias?: string;
  /** Groups the provider reported, when the method maps groups to roles. */
  idp_groups?: string[] | string;
  /** Set when the provider left the groups out because there were too many to list. */
  idp_groups_overage?: string[] | string;
}

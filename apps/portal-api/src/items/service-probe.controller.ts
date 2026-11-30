// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Logger,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import {
  AUTH_KINDS,
  type AuthKind,
  type CredentialPayload,
} from './credential.service.js';
import {
  ARCGIS_TOKEN_REFERER,
  exchangeBasicForArcgisToken,
} from './arcgis-auth.js';
import { safeFetch, UnsafeOutboundUrlError } from '../common/net-guards.js';
import {
  PROBE_MAX_BODY_BYTES,
  PROXY_FETCH_TIMEOUT_MS,
  readUpstreamText,
  UpstreamBodyTooLargeError,
} from '../common/proxy-stream.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';

/**
 * Inline service probe with optional ephemeral credential (#74).
 *
 * The wizard uses this when an ArcGIS / WMS / WFS endpoint returns
 * 401 / 403 / 499 to a public probe: the user types the token (or
 * username + password), we make the upstream call server-side with
 * the credential injected, and stream the JSON back. The credential
 * is NOT persisted by this endpoint -- callers reuse the same
 * payload shape against PUT /api/items/:id/credential after the
 * item has been created so the proxy keeps working.
 *
 * Authz: any logged-in user can probe.  Outbound fetches go
 * through `assertSafeOutboundUrl`, which refuses private / loopback
 * targets and DNS-rebinding tricks.  The earlier comment here said
 * the blast radius was equivalent to `fetch()` from the user's
 * browser; that's wrong because portal-api sits on the docker
 * compose network alongside postgres, keycloak, minio, and the
 * cloud-metadata endpoint, none of which the browser can reach.
 */

export class ProbeCredentialDto {
  @IsEnum(AUTH_KINDS) kind!: AuthKind;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(4096) token?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(256) username?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(1024) password?: string;
}

export class ProbeRequestDto {
  /** Service URL to fetch. The wizard hands us the URL the user
   *  pasted, after it's been split into a service-root form (we
   *  don't normalise here -- caller is responsible). */
  @IsUrl({ require_tld: false }) url!: string;

  /** Optional credential to inject. Omit for an anonymous probe.
   *  ValidateNested + Type make the nested rules run; without them
   *  an unknown kind was accepted and the probe went out anonymous. */
  @IsOptional()
  @ValidateNested()
  @Type(() => ProbeCredentialDto)
  credential?: ProbeCredentialDto;
}

@ApiTags('services', 'probe')
@ApiBearerAuth()
@Controller('services/probe')
export class ServiceProbeController {
  private readonly log = new Logger(ServiceProbeController.name);

  @Post()
  @AllowWhenReadOnly()
  async probe(
    @CurrentUser() user: AuthUser,
    @Body() dto: ProbeRequestDto,
  ): Promise<unknown> {
    // Build the credential payload up-front so a malformed shape
    // 400s before we ever touch the network.
    let credential: CredentialPayload | null = null;
    if (dto.credential) {
      credential = buildCredentialPayload(dto.credential);
    }

    // ArcGIS doesn't honour HTTP Basic on data endpoints (#76).
    // When the user gives us a Basic credential, exchange the
    // username + password for an ArcGIS token via the service's
    // self-described token endpoint and use that for the actual
    // upstream call. The ephemeral cache key is the username so
    // the wizard can re-probe (e.g. layer pick changed) without
    // a fresh round trip.
    if (credential && credential.kind === 'basic' && isArcgisRest(dto.url)) {
      try {
        const token = await exchangeBasicForArcgisToken({
          serviceUrl: dto.url,
          username: credential.username,
          password: credential.password,
          cacheKey: `probe|${user.id}`,
        });
        credential = {
          kind: 'arcgis_token',
          token,
          referer: ARCGIS_TOKEN_REFERER,
        };
      } catch (err) {
        return {
          ok: false,
          status: 401,
          statusText:
            err instanceof Error
              ? err.message
              : 'Could not exchange credentials for an ArcGIS token.',
          body: '',
        };
      }
    }

    // Compose the request: headers carry bearer / basic, the URL
    // gets ?token=... for arcgis_token. Same logic the per-item
    // proxy uses, deliberately copy-pasted here so the two paths
    // can evolve independently if the auth shapes diverge.
    const target = composeUrl(dto.url, credential);
    const headers = composeHeaders(credential);
    // ArcGIS service roots only emit JSON when ?f=json is set;
    // bake it into the URL if the caller didn't already.
    const finalUrl = ensureJsonFormat(target);

    // SSRF guard: safeFetch refuses private / loopback / single-label
    // hosts, re-checks the resolved IP to defeat DNS rebinding, and
    // re-validates every redirect hop so a public host that 302s
    // inward is caught too. The timeout keeps a black-holing upstream
    // from pinning the request.
    let upstream: Response;
    try {
      upstream = await safeFetch(finalUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof UnsafeOutboundUrlError) {
        throw new BadRequestException(err.message);
      }
      this.log.warn(
        `probe fetch failed user=${user.id} url=${maskCredential(finalUrl)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new BadRequestException(
        `Could not reach ${dto.url}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // Cap the body before it is parsed. The two tile proxies stream
    // with their own ceiling; this endpoint has to JSON.parse, so it
    // reads with the same kind of cutoff instead of Response.text(),
    // which would buffer a multi-GB 200 in the replica heap.
    const text = await readProbeBody(upstream);

    if (!upstream.ok) {
      // ArcGIS often returns 200 with an "error" body for token
      // problems, but some deployments use a real 4xx. Either way,
      // we want the wizard to recognise the auth case so it can
      // pop the credential form. Forward status + a short body so the
      // caller can branch on it; we don't mutate the body.
      return {
        ok: false,
        status: upstream.status,
        statusText: upstream.statusText,
        body: text.slice(0, 2000),
      };
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // Upstream returned a 200 with non-JSON. Treat as a soft
      // failure and let the wizard show the message.
      return {
        ok: false,
        status: 200,
        statusText: 'Upstream did not return JSON',
        body: text.slice(0, 2000),
      };
    }
    // Detect ArcGIS's 200-with-error envelope. Token-required errors
    // come back as { error: { code: 499, message: 'Token Required' } }.
    if (
      json &&
      typeof json === 'object' &&
      'error' in (json as Record<string, unknown>)
    ) {
      const err = (json as { error?: { code?: unknown; message?: unknown } })
        .error;
      const code =
        typeof err?.code === 'number' ? err.code : 0;
      const message =
        typeof err?.message === 'string' ? err.message : 'Upstream error';
      return {
        ok: false,
        status: code || 400,
        statusText: message,
        body: text.slice(0, 2000),
      };
    }
    return { ok: true, status: 200, body: json };
  }
}

function buildCredentialPayload(dto: ProbeCredentialDto): CredentialPayload {
  switch (dto.kind) {
    case 'bearer':
      if (!dto.token) {
        throw new BadRequestException('bearer requires a token');
      }
      return { kind: 'bearer', token: dto.token };
    case 'arcgis_token':
      if (!dto.token) {
        throw new BadRequestException('arcgis_token requires a token');
      }
      return { kind: 'arcgis_token', token: dto.token };
    case 'api_key':
      // A provider key belongs to a keyed basemap, not to a service probe.
      throw new BadRequestException('api_key is not a service credential');
    case 'basic':
      if (!dto.username || !dto.password) {
        throw new BadRequestException('basic requires username and password');
      }
      return {
        kind: 'basic',
        username: dto.username,
        password: dto.password,
      };
  }
}

function composeUrl(base: string, credential: CredentialPayload | null): string {
  if (credential?.kind === 'arcgis_token') {
    const u = new URL(base);
    u.searchParams.set('token', credential.token);
    return u.toString();
  }
  return base;
}

function composeHeaders(
  credential: CredentialPayload | null,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  if (credential?.kind === 'bearer') {
    headers.authorization = `Bearer ${credential.token}`;
  } else if (credential?.kind === 'basic') {
    const encoded = Buffer.from(
      `${credential.username}:${credential.password}`,
      'utf8',
    ).toString('base64');
    headers.authorization = `Basic ${encoded}`;
  } else if (credential?.kind === 'arcgis_token' && credential.referer) {
    headers.referer = credential.referer;
  }
  return headers;
}

function ensureJsonFormat(url: string): string {
  try {
    const u = new URL(url);
    if (!u.searchParams.has('f')) {
      u.searchParams.set('f', 'json');
    }
    return u.toString();
  } catch {
    // Caller will get a network failure on a malformed URL anyway;
    // surface that downstream rather than throwing here.
    return url;
  }
}

function maskCredential(url: string): string {
  return url.replace(/([?&]token=)[^&]+/gi, '$1***');
}

/**
 * Heuristic: does the URL look like an ArcGIS REST endpoint? Used
 * to decide whether to exchange Basic credentials for an ArcGIS
 * token (#76). We match either "/arcgis/rest/" anywhere in the
 * path (the canonical ArcGIS Server context) or any *.arcgis.com
 * host (covers ArcGIS Online's services{N}.arcgis.com fleet).
 */
function isArcgisRest(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname === 'arcgis.com' || u.hostname.endsWith('.arcgis.com')) {
      return true;
    }
    if (/\/arcgis\/rest\//i.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

async function readProbeBody(res: Response): Promise<string> {
  try {
    return await readUpstreamText(res, PROBE_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof UpstreamBodyTooLargeError) {
      throw new BadRequestException(
        `The service response is larger than ${Math.round(
          PROBE_MAX_BODY_BYTES / (1024 * 1024),
        )} MB, so it was not loaded.`,
      );
    }
    // A body that cannot be read at all is the old safeText failure:
    // an empty string, which the caller treats as a soft probe miss
    // rather than a 500.
    return '';
  }
}

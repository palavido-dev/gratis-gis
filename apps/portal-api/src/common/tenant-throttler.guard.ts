// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Optional, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerRequest,
  type ThrottlerStorage,
} from '@nestjs/throttler';

import { looksLikePrintReadCredential } from '../auth/print-read-credential.js';
import { looksLikeMcpCallCredential } from '../auth/mcp-call-credential.js';
import { McpCallCredentialService } from '../auth/mcp-call-credential.service.js';
import { looksLikeAiCallCredential } from '../auth/ai-call-credential.js';
import { AiCallCredentialService } from '../auth/ai-call-credential.service.js';
import { PrintReadCredentialService } from '../auth/print-read-credential.service.js';
import { presentedEsriToken } from '../auth/esri-token.js';
import { isMultiTenant } from './tenancy.js';

/**
 * Marks a route that checks a password or key, so every call counts
 * against the client address with the route's own tight limit,
 * whatever credential comes with it. Without it a person holding a
 * valid session could try guesses against many accounts at the
 * per-person rate instead of one shared per-address rate.
 */
export const THROTTLE_BY_ADDRESS_KEY = 'throttleByAddress';
export const ThrottleByAddress = (): MethodDecorator => SetMetadata(THROTTLE_BY_ADDRESS_KEY, true);

/**
 * Whether signed-in people are counted one by one (the default), rather
 * than every request against its client address. Always on with many
 * organizations. With one, `RATE_LIMIT_PER_PERSON=false` turns it off.
 */
export function perPersonLimits(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isMultiTenant()) return true;
  const v = env.RATE_LIMIT_PER_PERSON?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'no' || v === 'off');
}

/**
 * Request rate limits, by caller.
 *
 * One organization (the self-hosted default): people of one
 * organization often share an address (an office behind one NAT or
 * VPN, or a WAF in front of the install), and counting them all
 * against that address gave the whole office one budget. So the
 * per-person counts below apply here too, with one difference: there is
 * no organization ceiling, because there is only one organization.
 * Setting RATE_LIMIT_PER_PERSON=false goes back to counting every
 * request against its client address with the route's limit, exactly as
 * the stock ThrottlerGuard does.
 *
 * Many organizations (always per person): one organization must not use
 * up the budget of the others.
 * - Signed-out requests count against the address, as before.
 * - A request with a credential counts against the address in its
 *   own, wider budget before sign-in is checked
 *   (`AddressThrottlerGuard`), so a flood of made-up credentials from
 *   one address is still held back.
 * - Once signed in (`OrgThrottlerGuard`, after the auth guard) it
 *   counts against the person, with the route's limit, and then, with
 *   many organizations only and only when the person is still within
 *   that limit, against the organization, with a wider ceiling. A person who is already held
 *   back does not use up the organization's ceiling. A 429 from the
 *   ceiling says when to retry (Retry-After) and nothing else about
 *   the organization's count.
 * - Every count is per route: the key holds the controller and the
 *   handler, as the stock guard's does. So the organization ceiling is
 *   a ceiling per route, not one budget across the whole API.
 * - Requests the server makes to itself arrive from one address for
 *   every organization. A print render's layer reads carry a print
 *   credential, which is checked by its signature alone, so they count
 *   against the person the print is for instead of that address. A
 *   script run's API key can only be checked against the database, so
 *   before sign-in its requests still count against the address in
 *   the wider budget, and after sign-in against the person and the
 *   organization like any other.
 * - On a public route, a credential that signs nobody in (the route
 *   answers it as signed out) counts against the address with the
 *   route's limit, the same budget as signed-out requests. On other
 *   routes the auth guard refuses it.
 *
 * Counts are kept per API process, as before.
 */

/** Budget of one address for requests with a credential, in route limits. */
export const CREDENTIALED_ADDRESS_FACTOR = 10;
/** Ceiling of one organization, in route limits. */
export const ORG_CEILING_FACTOR = 20;

type ThrottledRequest = {
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, unknown>;
  user?: { id?: unknown; orgId?: unknown } | null;
};

export function presentsCredential(req: ThrottledRequest): boolean {
  const raw = req.headers?.authorization;
  if (typeof raw === 'string' && raw.toLowerCase().startsWith('bearer ')) return true;
  // ArcGIS Pro and other Esri clients send their token as `token=` or
  // `X-Esri-Authorization`, on the geoservices routes only. A bad one
  // signs nobody in and is counted by address like a bad bearer.
  return typeof req.path === 'string' && req.path.startsWith('/api/geoservices/') && presentedEsriToken(req) !== undefined;
}

/** The signed-in caller's ids, or null. */
function signedIn(req: ThrottledRequest): { id: string; orgId: string } | null {
  const user = req.user;
  if (!user) return null;
  const { id, orgId } = user;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof orgId !== 'string' || orgId.length === 0) return null;
  return { id, orgId };
}

/** `mcp:<person>` for a validly signed assistant call credential, else null. */
export function assistantTrackerKey(
  req: { headers?: Record<string, unknown> },
  mcpCall: Pick<McpCallCredentialService, 'signedUserId'> | undefined,
  aiCall?: Pick<AiCallCredentialService, 'signedUserId'>,
): string | null {
  const raw = req.headers?.authorization;
  if (typeof raw !== 'string') return null;
  const token = raw.slice('bearer '.length).trim();
  if (aiCall && looksLikeAiCallCredential(token)) {
    const aiUid = aiCall.signedUserId(token);
    return aiUid === null ? null : `ai:${aiUid}`;
  }
  if (!mcpCall || !looksLikeMcpCallCredential(token)) return null;
  const uid = mcpCall.signedUserId(token);
  return uid === null ? null : `mcp:${uid}`;
}

/**
 * Runs before the auth guard. Exactly the stock guard with one
 * organization; with many, a request that carries a credential is
 * counted in a wider per-address budget (see above).
 */
@Injectable()
export class AddressThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    @Optional() private readonly printRead?: PrintReadCredentialService,
    @Optional() private readonly mcpCall?: McpCallCredentialService,
    @Optional() private readonly aiCall?: AiCallCredentialService,
  ) {
    super(options, storage, reflector);
  }

  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    if (!perPersonLimits()) return super.handleRequest(props);
    if (this.reflector.getAllAndOverride<boolean>(THROTTLE_BY_ADDRESS_KEY, [props.context.getHandler(), props.context.getClass()])) {
      return super.handleRequest(props);
    }
    const { req } = this.getRequestResponse(props.context);
    if (!presentsCredential(req as ThrottledRequest)) return super.handleRequest(props);
    const printUser = this.printCredentialUser(req as ThrottledRequest);
    const byAddress = props.getTracker;
    return super.handleRequest({
      ...props,
      limit: props.limit * CREDENTIALED_ADDRESS_FACTOR,
      getTracker: printUser
        ? async () => `print:${printUser}`
        : async (r, c) => `credentialed:${await byAddress(r, c)}`,
    });
  }

  /**
   * Tool calls reach this process over loopback and carry a signed per-call
   * credential, so each is counted against the person it is for, not the
   * assistant vendor's address that every assistant user shares.
   */
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return assistantTrackerKey(req as ThrottledRequest, this.mcpCall, this.aiCall) ?? (await super.getTracker(req));
  }

  /** The person a validly signed print credential is for, or null. */
  private printCredentialUser(req: ThrottledRequest): string | null {
    const raw = req.headers?.authorization;
    if (!this.printRead || typeof raw !== 'string') return null;
    const token = raw.slice('bearer '.length).trim();
    if (!looksLikePrintReadCredential(token)) return null;
    return this.printRead.signedUserId(token);
  }
}

/**
 * Runs after the auth guard: the per-person count and, with many
 * organizations, the per-organization count (see above).
 */
@Injectable()
export class OrgThrottlerGuard extends ThrottlerGuard {
  /** The throttler name of an organization count in progress, by request. */
  private readonly orgCountName = new WeakMap<object, string>();

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    @Optional() private readonly mcpCall?: McpCallCredentialService,
    @Optional() private readonly aiCall?: AiCallCredentialService,
  ) {
    super(options, storage, reflector);
  }

  /** A public route answers an assistant's call as signed out; count the person anyway. */
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return assistantTrackerKey(req as ThrottledRequest, this.mcpCall, this.aiCall) ?? (await super.getTracker(req));
  }

  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (!perPersonLimits() || context.getType() !== 'http') return true;
    if (this.reflector.getAllAndOverride<boolean>(THROTTLE_BY_ADDRESS_KEY, [context.getHandler(), context.getClass()])) {
      return true;
    }
    const req = context.switchToHttp().getRequest<ThrottledRequest>();
    // A request without a credential was counted by address already.
    return !presentsCredential(req);
  }

  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const { req } = this.getRequestResponse(props.context);
    const caller = signedIn(req as ThrottledRequest);
    if (!caller) {
      // The credential signed nobody in (a public route answers it as
      // signed out): the plain address budget, shared with signed-out
      // requests to the same route.
      return super.handleRequest(props);
    }
    // The person first: a person already held back is refused here,
    // and their requests never count against the organization. The
    // organization's count sets no rate headers, so the headers the
    // client sees are the person's own.
    const byPerson = await super.handleRequest({
      ...props,
      getTracker: async () => `user:${caller.id}`,
    });
    // One organization has no one to protect from itself: no ceiling.
    if (!isMultiTenant()) return byPerson;
    const name = props.throttler.name ?? 'default';
    this.orgCountName.set(req, name);
    try {
      return await super.handleRequest({
        ...props,
        throttler: { ...props.throttler, setHeaders: false },
        limit: props.limit * ORG_CEILING_FACTOR,
        getTracker: async () => `org:${caller.orgId}`,
      });
    } finally {
      this.orgCountName.delete(req);
    }
  }

  /**
   * A 429 from the organization ceiling still carries Retry-After, the
   * seconds until the block ends, as the stock guard sends. The other
   * rate headers stay off, so the answer shows no organization-wide
   * counts.
   */
  protected override async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    const { req, res } = this.getRequestResponse(context);
    const name = this.orgCountName.get(req);
    if (name !== undefined && detail.isBlocked) {
      const suffix = name === 'default' ? '' : `-${name}`;
      this.setResponseHeader(res, `Retry-After${suffix}`, detail.timeToBlockExpire);
    }
    return super.throwThrottlingException(context, detail);
  }
}

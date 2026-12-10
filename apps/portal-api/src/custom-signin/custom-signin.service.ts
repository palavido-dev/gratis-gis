// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { normalizeCustomHostname } from '../common/custom-domain.js';
import { currentHost, tenantScheme } from '../common/tenant-host.js';
import { runAsAnonymous, runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** How long a code may wait between the consent page and the custom host. */
export const CODE_TTL_S = 60;
/** A session ends after this long without use ... */
export const SESSION_IDLE_S = 8 * 3600;
/** ... and never lasts longer than this in all. */
export const SESSION_ABSOLUTE_S = 7 * 24 * 3600;

/**
 * Cookie names. On https they carry the `__Host-` prefix, so a browser
 * refuses one with a Domain and a sibling address can never set or read
 * it. Where the install is served over plain http (only a local or test
 * setup: a hosted install is always https) a browser would drop a Secure
 * cookie, so the prefix and the Secure flag are left off there.
 */
const cookiePrefix = (): string => (tenantScheme() === 'https' ? '__Host-' : '');
export const sessionCookieName = (): string => `${cookiePrefix()}gg_cs`;
export const stateCookieName = (): string => `${cookiePrefix()}gg_cs_state`;
export const nextCookieName = (): string => `${cookiePrefix()}gg_cs_next`;

const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const CODE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function newOpaqueValue(): string {
  return randomBytes(32).toString('base64url');
}

export function isStateShape(v: unknown): v is string {
  return typeof v === 'string' && STATE_SHAPE.test(v);
}

export function isCodeShape(v: unknown): v is string {
  return typeof v === 'string' && CODE_SHAPE.test(v);
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * One answer for every reason the hand-off cannot happen (a name that is
 * not this org's, not verified, a malformed one), so the consent page
 * tells a caller nothing about other orgs' domains.
 */
export function notAvailable(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    code: 'custom_signin_not_available',
    message: 'Signing in at that address is not available.',
  });
}

@Injectable()
export class CustomSigninService {
  private readonly log = new Logger(CustomSigninService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authSync: AuthSyncService,
  ) {}

  /**
   * The verified custom host of the org named by the ADDRESS this
   * request came to (never by the token or the body), or a uniform
   * refusal. Runs under the caller's org stamp, so only this org's own
   * domains are visible.
   */
  async verifiedHostOfThisOrg(raw: unknown): Promise<string> {
    const host = currentHost();
    if (host === undefined || host.custom === true) throw notAvailable();
    if (typeof raw !== 'string') throw notAvailable();
    const n = normalizeCustomHostname(raw);
    if (!n.ok || n.hostname !== raw) throw notAvailable();
    const row = await this.prisma.orgCustomDomain.findFirst({
      where: { orgId: host.orgId, hostname: n.hostname, state: { in: ['verified', 'active'] } },
      select: { hostname: true },
    });
    if (!row) throw notAvailable();
    return row.hostname;
  }

  /**
   * After the person agreed on the consent page: store one code bound to
   * this member, this host and this state, and give back where to send
   * the browser. The member is the signed-in caller at the org address.
   */
  async issueCode(user: AuthUser, rawHost: unknown, state: unknown): Promise<{ redirect: string }> {
    const host = await this.verifiedHostOfThisOrg(rawHost);
    if (!isStateShape(state)) throw notAvailable();
    const at = currentHost();
    if (at === undefined || at.orgId !== user.orgId) throw notAvailable();
    const code = newOpaqueValue();
    await this.prisma.customLoginCode.create({
      data: {
        orgId: user.orgId,
        memberId: user.id,
        hostname: host,
        codeHash: sha256(code),
        stateHash: sha256(state),
        expiresAt: new Date(Date.now() + CODE_TTL_S * 1000),
      },
    });
    const url = new URL(`${tenantScheme()}://${host}/api/custom-signin/finish`);
    url.searchParams.set('code', code);
    url.searchParams.set('state', state);
    return { redirect: url.toString() };
  }

  /**
   * Trade a code for a session at the host the code was made for. One
   * statement checks host, state, expiry, single use, the domain and the
   * member. Returns the cookie value, or null on any miss.
   */
  async redeem(code: string, state: string, host: string): Promise<string | null> {
    if (!isCodeShape(code) || !isStateShape(state)) return null;
    const handle = newOpaqueValue();
    const rows = await runAsAnonymous(
      async () =>
        await this.prisma.$queryRaw<Array<{ org_id: string; member_id: string }>>(
          Prisma.sql`SELECT org_id, member_id FROM gg_custom_login_redeem(${sha256(code)}, ${sha256(state)}, ${host}, ${sha256(handle)}, ${SESSION_IDLE_S}::int, ${SESSION_ABSOLUTE_S}::int)`,
        ),
    );
    return rows[0] ? handle : null;
  }

  /**
   * Who a session cookie is at this host, or null. Host and org come
   * from the request router. The principal is rebuilt from the live
   * member row every time, so disabling a person ends their session at
   * once.
   */
  async resolve(token: string, host: string, orgId: string): Promise<AuthUser | null> {
    if (!isStateShape(token)) return null;
    const hash = sha256(token);
    const rows = await runAsAnonymous(
      async () =>
        await this.prisma.$queryRaw<Array<{ member_id: string; stale: boolean }>>(
          Prisma.sql`SELECT member_id, stale FROM gg_custom_session_member(${hash}, ${host}, ${orgId}::uuid)`,
        ),
    );
    const row = rows[0];
    if (!row) return null;
    if (row.stale) {
      await runAsAnonymous(
        async () =>
          await this.prisma.$queryRaw(
            Prisma.sql`SELECT gg_custom_session_touch(${hash}, ${host}, ${orgId}::uuid, ${SESSION_IDLE_S}::int)`,
          ),
      ).catch((err: unknown) => this.log.warn(`Could not extend a session: ${String(err)}`));
    }
    return await this.authSync.principalForCustomSession(row.member_id, orgId);
  }

  /** End one session (sign out). Runs under the signed-in caller's org stamp. */
  async end(token: string, orgId: string): Promise<void> {
    if (!isStateShape(token)) return;
    await this.prisma.customSession.deleteMany({ where: { tokenHash: sha256(token), orgId } });
  }

  /** Housekeeping: remove what can no longer be used. */
  async sweep(): Promise<{ sessions: number; codes: number }> {
    return await runAsSystem('custom-signin-sweep', async () => {
      const now = new Date();
      const sessions = await this.prisma.customSession.deleteMany({
        where: { OR: [{ expiresAt: { lt: now } }, { absoluteExpiresAt: { lt: now } }] },
      });
      const codes = await this.prisma.customLoginCode.deleteMany({
        where: {
          OR: [
            { expiresAt: { lt: new Date(now.getTime() - 3600_000) } },
            { usedAt: { lt: new Date(now.getTime() - 3600_000) } },
          ],
        },
      });
      return { sessions: sessions.count, codes: codes.count };
    });
  }
}

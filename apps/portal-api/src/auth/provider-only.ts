// SPDX-License-Identifier: AGPL-3.0-or-later
import { BlockList, isIP } from 'node:net';

/**
 * Provider sign-in only, for an install that serves one organization.
 *
 * When on, the API accepts a person only if their token came through the
 * one sign-in method the org named (the token's `idp_alias`). A password
 * sign-in carries no alias, so MFA and Conditional Access at the provider
 * cannot be skipped by typing a portal password. One named local admin
 * (the break-glass account) is exempt, optionally limited to some
 * addresses, and everything it does is written to the audit log.
 */

export interface ProviderOnlyPolicy {
  /** Alias of the only sign-in method accepted. */
  alias: string;
  /** Local user id of the break-glass admin, or null when none is named. */
  breakGlassUserId: string | null;
  /** Addresses or CIDR ranges the break-glass account may use. Empty means anywhere. */
  allowedIps: string[];
  /** `env` when the operator forces it with GRATIS_SIGN_IN_PROVIDER_ONLY. */
  source: 'org' | 'env';
}

export const PROVIDER_ONLY_MESSAGE =
  'This organization requires signing in through its identity provider. Sign out and sign in again with it.';

/**
 * The 401 for the emergency account used from an address that is not on its
 * list. The page says so, without listing the allowed addresses.
 */
export function emergencyAddressBody(): { statusCode: 401; code: 'emergency_address'; message: string } {
  return { statusCode: 401, code: 'emergency_address', message: PROVIDER_ONLY_MESSAGE };
}

/**
 * The 401 for a session this organization no longer accepts. `code` lets a
 * page say it in plain words, and `provider` names the one sign-in method
 * to use instead (its alias), so the page can send the person straight to it.
 */
export function providerRequiredBody(alias: string | null): {
  statusCode: 401;
  code: 'provider_required';
  message: string;
  provider?: string;
} {
  return {
    statusCode: 401,
    code: 'provider_required',
    message: PROVIDER_ONLY_MESSAGE,
    ...(alias ? { provider: alias } : {}),
  };
}

export const MAX_BREAK_GLASS_IPS = 20;

/** Split "10.0.0.0/8" into parts. Returns null when it is not an address or range. */
function parseRange(entry: string): { addr: string; prefix: number | null; family: 'ipv4' | 'ipv6' } | null {
  const [addr, rest, ...extra] = entry.trim().split('/');
  if (extra.length > 0 || addr === undefined) return null;
  const v = isIP(addr);
  if (v === 0) return null;
  const family = v === 4 ? 'ipv4' : 'ipv6';
  if (rest === undefined) return { addr, prefix: null, family };
  if (!/^\d{1,3}$/.test(rest)) return null;
  const prefix = Number(rest);
  if (prefix > (v === 4 ? 32 : 128)) return null;
  return { addr, prefix, family };
}

/** Validate an admin's list. Returns the cleaned list or throws an Error with a plain message. */
export function parseAllowedIps(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('The address list must be a list.');
  if (input.length > MAX_BREAK_GLASS_IPS) {
    throw new Error(`Use at most ${MAX_BREAK_GLASS_IPS} addresses or ranges.`);
  }
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.trim() === '') throw new Error('Each address must be text.');
    const entry = raw.trim();
    if (parseRange(entry) === null) {
      throw new Error(`"${entry.slice(0, 60)}" is not an address or range such as 203.0.113.7 or 10.0.0.0/8.`);
    }
    out.push(entry);
  }
  return out;
}

/** Whether `ip` is inside the list. An empty list allows every address. */
export function ipAllowed(list: readonly string[], ip: string | undefined): boolean {
  if (list.length === 0) return true;
  if (ip === undefined || ip === '') return false;
  // An IPv4 address seen by a dual-stack socket arrives as ::ffff:a.b.c.d.
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const v = isIP(plain);
  if (v === 0) return false;
  const bl = new BlockList();
  for (const entry of list) {
    const r = parseRange(entry);
    if (r === null) continue;
    if (r.prefix === null) bl.addAddress(r.addr, r.family);
    else bl.addSubnet(r.addr, r.prefix, r.family);
  }
  return bl.check(plain, v === 4 ? 'ipv4' : 'ipv6');
}

/** What the policy says about one sign-in. */
export type ProviderOnlyVerdict = 'ok' | 'break_glass' | 'refused' | 'emergency_address';

export function judge(
  policy: ProviderOnlyPolicy,
  who: { userId: string; idpAlias: string | null | undefined; ip: string | undefined },
): ProviderOnlyVerdict {
  if (who.idpAlias === policy.alias) return 'ok';
  if (policy.breakGlassUserId !== null && who.userId === policy.breakGlassUserId) {
    return ipAllowed(policy.allowedIps, who.ip) ? 'break_glass' : 'emergency_address';
  }
  return 'refused';
}

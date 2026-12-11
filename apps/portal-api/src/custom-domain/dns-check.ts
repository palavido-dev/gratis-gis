// SPDX-License-Identifier: AGPL-3.0-or-later
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Logger } from '@nestjs/common';

/**
 * The two DNS facts the check needs, behind a small interface so tests
 * do not touch the network.
 */
export interface DnsLookup {
  cname(host: string): Promise<string[]>;
  txt(host: string): Promise<string[]>;
  addresses(host: string): Promise<string[]>;
}

/** Name of the TXT record that proves control of a hostname. */
export function challengeName(hostname: string): string {
  return `_gratisgis-challenge.${hostname}`;
}

/** The value the TXT record must hold. */
export function challengeValue(token: string): string {
  return `gratisgis-verify=${token}`;
}

/**
 * Public resolvers, asked directly. The host's own resolver may hold a
 * cached "no such name" from a check made before the admin added the
 * record, which would delay verification by many minutes.
 */
export const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

/**
 * The servers to ask. `GRATIS_DNS_SERVERS` (comma separated) overrides the
 * default; the word `system` means the host's own resolver.
 */
export function configuredServers(
  env: string | undefined = process.env.GRATIS_DNS_SERVERS,
): string[] {
  const list = (env ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (list.length === 0) return PUBLIC_RESOLVERS;
  if (list.length === 1 && list[0]!.toLowerCase() === 'system') return [];
  const good = list.filter((x) => isIP(x) !== 0);
  if (good.length !== list.length) {
    new Logger('DnsCheck').warn(
      `GRATIS_DNS_SERVERS has entries that are not IP addresses; ignoring them: ${list.filter((x) => isIP(x) === 0).join(', ')}`,
    );
  }
  return good.length > 0 ? good : PUBLIC_RESOLVERS;
}

const NOT_FOUND = ['ENODATA', 'ENOTFOUND', 'NXDOMAIN', 'NODATA'];
const UNREACHABLE = [
  'ETIMEOUT',
  'ECONNREFUSED',
  'ESERVFAIL',
  'EREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
];

/**
 * Short timeouts so a failed check returns in a few seconds. The named
 * servers are asked first; if they cannot be reached the host's own
 * resolver is tried. A missing record is an empty list.
 */
export function systemDns(servers: string[] = configuredServers()): DnsLookup {
  const make = (custom: boolean) => {
    const r = new Resolver({ timeout: 1500, tries: 1 });
    if (custom && servers.length > 0) r.setServers(servers);
    return r;
  };
  const ask = async <T>(fn: (r: Resolver) => Promise<T[]>): Promise<T[]> => {
    const attempt = async (custom: boolean) => {
      try {
        return await fn(make(custom));
      } catch (err) {
        const code = (err as { code?: string }).code ?? '';
        if (NOT_FOUND.includes(code)) return [] as T[];
        throw err;
      }
    };
    if (servers.length === 0) return attempt(false);
    try {
      return await attempt(true);
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      if (!UNREACHABLE.includes(code)) throw err;
      return attempt(false);
    }
  };
  return {
    cname: (h) => ask((r) => r.resolveCname(h)),
    txt: async (h) => (await ask((r) => r.resolveTxt(h))).map((chunks) => chunks.join('')),
    addresses: async (h) => {
      const [a, aaaa] = await Promise.all([ask((r) => r.resolve4(h)), ask((r) => r.resolve6(h))]);
      return [...a, ...aaaa];
    },
  };
}

export type DnsCheckResult =
  { ok: true } | { ok: false; reason: 'no_txt' | 'wrong_txt' | 'no_route' | 'dns_error' };

const strip = (s: string) => s.trim().toLowerCase().replace(/\.$/, '');

/**
 * Check one custom hostname: the TXT record carries the org's token,
 * and the name points at the org's own address `target` (a CNAME to
 * it, or, when the DNS host flattens CNAMEs, addresses that match).
 * Both must hold.
 */
export async function checkCustomDomain(
  dns: DnsLookup,
  hostname: string,
  token: string,
  target: string,
): Promise<DnsCheckResult> {
  try {
    const txts = await dns.txt(challengeName(hostname));
    if (txts.length === 0) return { ok: false, reason: 'no_txt' };
    const want = challengeValue(token);
    if (!txts.some((t) => t.trim() === want)) return { ok: false, reason: 'wrong_txt' };

    const cnames = (await dns.cname(hostname)).map(strip);
    if (cnames.includes(strip(target))) return { ok: true };
    // A CNAME to something else is never accepted, whatever it resolves to.
    if (cnames.length > 0) return { ok: false, reason: 'no_route' };
    const mine = await dns.addresses(hostname);
    const theirs = new Set(await dns.addresses(target));
    if (mine.length > 0 && mine.every((a) => theirs.has(a))) return { ok: true };
    return { ok: false, reason: 'no_route' };
  } catch {
    return { ok: false, reason: 'dns_error' };
  }
}

/**
 * The re-check of an address that is already live. Either proof is
 * enough: the TXT record still holds the token, or the name is still a
 * CNAME to the org's own address (never just matching addresses). So an admin who tidies away
 * the verification record, while the address still works, does not
 * lose it. It fails only when neither holds. If DNS cannot be read
 * well enough to tell (an error with no proof from the other record)
 * that is `dns_error`, never a failure.
 */
export async function checkLiveDomain(
  dns: DnsLookup,
  hostname: string,
  token: string,
  target: string,
): Promise<DnsCheckResult> {
  const full = await checkCustomDomain(dns, hostname, token, target);
  if (full.ok) return full;
  let errored = full.reason === 'dns_error';
  try {
    const txts = await dns.txt(challengeName(hostname));
    if (txts.some((t) => t.trim() === challengeValue(token))) return { ok: true };
  } catch {
    errored = true;
  }
  try {
    const cnames = (await dns.cname(hostname)).map(strip);
    if (cnames.includes(strip(target))) return { ok: true };
    // Matching addresses are not a proof on their own: every org's address
    // resolves to the same shared server, so any org would pass. That proof
    // counts only together with the TXT token (checkCustomDomain).
  } catch {
    errored = true;
  }
  return errored ? { ok: false, reason: 'dns_error' } : { ok: false, reason: 'no_route' };
}

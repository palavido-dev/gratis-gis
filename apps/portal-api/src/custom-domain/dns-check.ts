// SPDX-License-Identifier: AGPL-3.0-or-later
import { Resolver } from 'node:dns/promises';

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

/** The system resolver with short timeouts. A missing record is an empty list. */
export function systemDns(): DnsLookup {
  const make = () => new Resolver({ timeout: 3000, tries: 2 });
  const quiet = async <T>(p: Promise<T[]>): Promise<T[]> => {
    try {
      return await p;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENODATA' || code === 'ENOTFOUND' || code === 'NXDOMAIN' || code === 'NODATA') {
        return [];
      }
      throw err;
    }
  };
  return {
    cname: (h) => quiet(make().resolveCname(h)),
    txt: async (h) => (await quiet(make().resolveTxt(h))).map((chunks) => chunks.join('')),
    addresses: async (h) => {
      const r = make();
      const [a, aaaa] = await Promise.all([quiet(r.resolve4(h)), quiet(r.resolve6(h))]);
      return [...a, ...aaaa];
    },
  };
}

export type DnsCheckResult =
  | { ok: true }
  | { ok: false; reason: 'no_txt' | 'wrong_txt' | 'no_route' | 'dns_error' };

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

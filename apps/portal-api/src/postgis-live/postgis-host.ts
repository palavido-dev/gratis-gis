// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which hosts a new PostGIS Live connection may use.
 *
 * A self-hosted portal's normal target is a database on the LAN, so
 * RFC1918 and Tailscale (CGNAT) addresses stay allowed. What is not
 * allowed is the portal talking to itself: loopback, link-local
 * (cloud metadata lives in 169.254.0.0/16), multicast, the Compose
 * service names of this stack, and the addresses of the API's own
 * network interfaces (its container address on the Compose network,
 * which reaches the stack's other services by IP). Whole private
 * ranges are not blocked: on a host-network install they are the LAN.
 * The portal's own database (the host, port and database name in
 * DATABASE_URL and its system, migrate and owner variants) is refused by
 * `assertNotPortalDatabase`; other databases on the same server stay
 * allowed. An operator can refuse more with POSTGIS_LIVE_DENY_HOSTS, a comma
 * list of host names, IP addresses and IPv4 ranges such as
 * 172.18.0.0/16. On a host-network install the API's own addresses
 * include the machine's LAN address, so a database on the same
 * machine needs POSTGIS_LIVE_ALLOW_HOSTS: host names or addresses
 * listed there are exempt from the own-address rule (never from the
 * loopback, link-local or deny-list rules). An existing saved connection
 * is left alone when its host does not change, so an upgrade does
 * not drop a database that was already working.
 */
import { Resolver, lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

import { BadRequestException, Logger } from '@nestjs/common';

/** Service names this compose stack uses. A short LAN hostname that
 *  is not in this set is still allowed. */
const STACK_HOSTS = new Set([
  'postgres',
  'keycloak',
  'minio',
  'portal-api',
  'portal-web',
  'portal-worker',
  'pointcloud-worker',
  'caddy',
  'chromium',
  'chromium-1',
  'chromium-2',
  'pg_tileserv',
  'nominatim',
  'bootstrap',
  'script-runner',
  'script-executor',
]);

export type HostLookup = (host: string) => Promise<ReadonlyArray<{ address: string }>>;

/** Addresses and names refused on top of the fixed rules. */
export interface HostDenials {
  /** The API's own interface addresses, canonical form. */
  own: ReadonlySet<string>;
  /** Host names from the deny list, lower case. */
  names: ReadonlySet<string>;
  /** Single addresses from the deny list, canonical form. */
  addresses: ReadonlySet<string>;
  /** IPv4 ranges from the deny list, as [network, mask]. */
  ranges: ReadonlyArray<readonly [number, number]>;
  /** POSTGIS_LIVE_ALLOW_HOSTS names (lower case) and addresses that
   *  the own-address rule does not apply to. */
  allowNames: ReadonlySet<string>;
  allowAddresses: ReadonlySet<string>;
}

/**
 * Build the denials from this process: its network interfaces and
 * POSTGIS_LIVE_DENY_HOSTS. Read on every check so a test or a changed
 * interface is picked up without a restart.
 */
export function currentHostDenials(
  env: Record<string, string | undefined> = process.env,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): HostDenials {
  const own = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      const ip = unwrapIp(entry.address.toLowerCase());
      if (ip) own.add(ip);
    }
  }
  const names = new Set<string>();
  const addresses = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  for (const raw of (env.POSTGIS_LIVE_DENY_HOSTS ?? '').split(',')) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(item);
    if (cidr) {
      const bits = Number(cidr[2]);
      const base = ipv4ToInt(cidr[1]!);
      if (base !== null && bits <= 32) {
        const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
        ranges.push([(base & mask) >>> 0, mask]);
      }
      continue;
    }
    const ip = unwrapIp(item);
    if (ip) addresses.add(ip);
    else names.add(item);
  }
  const allowNames = new Set<string>();
  const allowAddresses = new Set<string>();
  for (const raw of (env.POSTGIS_LIVE_ALLOW_HOSTS ?? '').split(',')) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    const ip = unwrapIp(item);
    if (ip) allowAddresses.add(ip);
    else allowNames.add(item);
  }
  return { own, names, addresses, ranges, allowNames, allowAddresses };
}

/**
 * The host as it is checked and dialed: trimmed, with any trailing
 * dots removed (`postgres.` names the same host as `postgres`).
 */
export function normalizePostgisHost(host: string): string {
  const trimmed = host.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end -= 1;
  return trimmed.slice(0, end);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
}

function isDeniedAddress(
  ip: string,
  denials: HostDenials,
  allowedName = false,
): boolean {
  if (denials.addresses.has(ip)) return true;
  if (denials.own.has(ip) && !allowedName && !denials.allowAddresses.has(ip)) {
    return true;
  }
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return denials.ranges.some(([net, mask]) => ((n & mask) >>> 0) === net);
}

const defaultLookup: HostLookup = async (host) => {
  const answers = await dnsLookup(host, { all: true, verbatim: true });
  return answers;
};

/**
 * Why a host must not be used, or null when it is fine. Synchronous:
 * no DNS. Callers that have a hostname still need
 * `assertPostgisHost` so a name that resolves to a blocked address
 * is refused too.
 */
export function postgisHostBlockReason(
  host: string,
  denials: HostDenials = currentHostDenials(),
): string | null {
  const trimmed = normalizePostgisHost(host).toLowerCase();
  if (trimmed.length === 0) return 'empty';
  if (trimmed === 'localhost' || trimmed.endsWith('.localhost')) {
    return 'loopback';
  }
  if (STACK_HOSTS.has(trimmed)) return 'stack-service';
  if (denials.names.has(trimmed)) return 'denied';
  const ip = unwrapIp(trimmed);
  if (ip !== null && isBlockedAddress(ip)) return 'blocked-address';
  if (ip !== null && isDeniedAddress(ip, denials)) return 'denied';
  return null;
}

/**
 * Refuse a new connection target. DNS failures are reported as
 * "could not resolve" rather than the resolver's own text.
 */
export async function assertPostgisHost(
  host: string,
  lookup: HostLookup = defaultLookup,
  denials: HostDenials = currentHostDenials(),
  stack: StackAddresses = defaultStack,
): Promise<void> {
  const reason = postgisHostBlockReason(host, denials);
  if (reason) throw new BadRequestException(REFUSAL);
  const trimmed = normalizePostgisHost(host);
  const literal = unwrapIp(trimmed.toLowerCase());
  let answers: ReadonlyArray<{ address: string }>;
  if (literal !== null) {
    answers = [{ address: literal }];
  } else {
    try {
      answers = await lookup(trimmed);
    } catch {
      throw new BadRequestException('That host could not be resolved.');
    }
    if (answers.length === 0) {
      throw new BadRequestException('That host could not be resolved.');
    }
  }
  const known = await stack();
  if (known === null) throw new BadRequestException(STACK_PENDING);
  if (!answersAllowed(trimmed, answers, denials, 'new', known)) {
    throw new BadRequestException(REFUSAL);
  }
}

/**
 * The addresses the stack's own services answer with right now, or
 * null while no complete answer has been found yet.
 */
export type StackAddresses = () => Promise<ReadonlySet<string> | null>;

const STACK_PENDING = "Checking this portal's own addresses. Try again in a moment.";

const STACK_CACHE_MS = 30_000;
const STACK_RETRY_MS = 5_000;
const STACK_LOOKUP_MS = 1_000;
/** A late IPv6 answer is waited for this long once the IPv4 answer is in. */
const STACK_AAAA_GRACE_MS = 250;
/** After this many unfinished refreshes in a row, or this long, stop waiting. */
const STACK_SETTLE_RUNS = 3;
const STACK_SETTLE_MS = 10_000;
/** How often the unfinished-list warning repeats. */
const STACK_WARN_EVERY_MS = 600_000;

interface StackDeps {
  /** All addresses a name answers with. Rejects with the resolver's error. */
  resolve: (name: string) => Promise<ReadonlyArray<{ address: string }>>;
  /** The API's own interface addresses. */
  own: () => ReadonlySet<string>;
  now: () => number;
  /** Called when a refresh could not finish (repeated now and then) and when the wait is given up. */
  warn?: (message: string) => void;
  /** Called when a list first settles, with its size. */
  info?: (message: string) => void;
}

const NOT_HERE = new Set(['ENOTFOUND', 'ENODATA']);

/**
 * The addresses of the stack's service names, kept fresh in the
 * background. They count only when the stack is really beside the API:
 * `portal-api` must resolve to one of the API's own addresses, as it
 * does on the Compose network. On a host-network, NAS or no-Docker
 * install, single-label names go to the site's DNS, where "postgres"
 * may be a real database server on the LAN, so the set stays empty.
 * (The lookups use the nameservers in resolv.conf and not /etc/hosts.)
 *
 * A name that does not exist is skipped. A refresh that fails any
 * other way keeps the last good set. A query never waits on a refresh
 * once there is a set to serve. Until a first set exists the answer is
 * null and callers refuse new connections, but only for a bounded
 * time: after a few unfinished refreshes in a row, the question is
 * settled with what is known. If `portal-api` itself cannot be looked
 * up, the stack is taken as not beside the API (an empty set); if it
 * was found, a stack name that keeps failing is taken as absent. The
 * fixed rules (loopback, link-local, the deny list) apply either way,
 * and refreshes carry on in the background.
 */
export function createStackResolver(deps: StackDeps): StackAddresses {
  let value: ReadonlySet<string> | null = null;
  let freshUntil = 0;
  let inFlight: Promise<void> | null = null;
  let unfinishedRuns = 0;
  let firstUnfinishedAt = 0;
  let lastWarnAt = -Infinity;

  const lookup = async (name: string) =>
    Promise.race([
      deps.resolve(name),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })),
          STACK_LOOKUP_MS,
        ).unref(),
      ),
    ]);

  const settled = (set: ReadonlySet<string>, why: string) => {
    const first = value === null;
    value = set;
    unfinishedRuns = 0;
    freshUntil = deps.now() + STACK_CACHE_MS;
    if (first) deps.info?.(`Stack addresses known: ${set.size} (${why}).`);
  };

  const refresh = async (): Promise<void> => {
    let incomplete = false;
    let selfFailed = false;
    const found = new Set<string>();
    const outcome = async (name: string) => {
      try {
        return await lookup(name);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code ?? '';
        if (!NOT_HERE.has(code)) {
          incomplete = true;
          if (name === 'portal-api') selfFailed = true;
        }
        return [];
      }
    };
    const self = await outcome('portal-api');
    const own = deps.own();
    const beside = self.some((a) => {
      const ip = unwrapIp(a.address.toLowerCase());
      return ip !== null && own.has(ip);
    });
    if (!incomplete && !beside) return settled(new Set(), 'not beside the stack');
    if (!selfFailed) {
      await Promise.all(
        [...STACK_HOSTS].map(async (name) => {
          for (const answer of await outcome(name)) {
            const ip = unwrapIp(answer.address.toLowerCase());
            if (ip) found.add(ip);
          }
        }),
      );
    }
    if (!incomplete) return settled(found, 'beside the stack');

    // Unfinished: keep the last good set; with none, wait a bounded time.
    const now = deps.now();
    freshUntil = now + STACK_RETRY_MS;
    const warn = (message: string) => {
      if (now - lastWarnAt < STACK_WARN_EVERY_MS) return;
      lastWarnAt = now;
      deps.warn?.(message);
    };
    if (value === null) {
      if (unfinishedRuns === 0) firstUnfinishedAt = now;
      unfinishedRuns += 1;
      if (unfinishedRuns >= STACK_SETTLE_RUNS || now - firstUnfinishedAt >= STACK_SETTLE_MS) {
        value = selfFailed ? new Set() : found;
        lastWarnAt = -Infinity;
        warn(
          selfFailed
            ? "Could not look up this stack's service names; taking this install as not beside the stack. Lookups carry on in the background."
            : "Some of this stack's service names keep failing to look up; taking them as absent. Lookups carry on in the background.",
        );
        return;
      }
    }
    if (value !== null) {
      warn("Some of this stack's service names could not be looked up. Lookups carry on in the background.");
    }
  };

  const start = () => {
    inFlight ??= refresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return async () => {
    if (value === null) {
      // Retry at most every few seconds; in between, answer "not yet".
      if (freshUntil === 0 || deps.now() >= freshUntil) await start();
    } else if (deps.now() >= freshUntil) {
      void start();
    }
    return value;
  };
}

let stackOverride: StackAddresses | null = null;
/** Tests only: a fixed answer, so they do not reach real DNS. */
export function setStackAddressesForTests(fn: StackAddresses | null): void {
  stackOverride = fn;
}
const defaultStack: StackAddresses = () => (stackOverride ?? stackServiceAddresses)();

type NameResolver = {
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
};

/**
 * Look a name up with c-ares and the container's own resolver, off
 * libuv's thread pool, so a slow lookup of a name an author typed
 * cannot delay this one. The IPv4 answer counts as soon as it is in;
 * IPv6 gets a short grace; if it is late or fails, the name's last
 * IPv6 addresses (kept in `lastV6`) stand in for it, and a name with
 * no IPv6 records forgets them.
 */
export async function resolveStackName(
  resolver: NameResolver,
  name: string,
  graceMs: number = STACK_AAAA_GRACE_MS,
  lastV6: Map<string, string[]> = new Map(),
): Promise<Array<{ address: string }>> {
  type Outcome = { ok: true; v: string[] } | { ok: false; e: unknown };
  const wrap = (p: Promise<string[]>): Promise<Outcome> =>
    p.then(
      (v): Outcome => ({ ok: true, v }),
      (e: unknown): Outcome => ({ ok: false, e }),
    );
  const p4 = wrap(resolver.resolve4(name));
  const p6 = wrap(resolver.resolve6(name));
  const r4 = await p4;
  const r6 = r4.ok
    ? await Promise.race([
        p6,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), graceMs).unref()),
      ])
    : await p6;
  const out: Array<{ address: string }> = [];
  for (const r of [r4, r6]) {
    if (r && r.ok) out.push(...r.v.map((address) => ({ address })));
  }
  if (r6 && r6.ok) lastV6.set(name, r6.v);
  else if (r6 && !r6.ok && NOT_HERE.has((r6.e as { code?: string } | null)?.code ?? '')) lastV6.delete(name);
  else if (r4.ok) out.push(...(lastV6.get(name) ?? []).map((address) => ({ address })));
  if (out.length > 0) return out;
  const failure = [r4, r6].find(
    (r) => r && !r.ok && !NOT_HERE.has((r.e as { code?: string } | null)?.code ?? ''),
  );
  if (failure && !failure.ok) throw failure.e;
  throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
}

const lastStackV6 = new Map<string, string[]>();

async function resolveWithResolver(name: string): Promise<Array<{ address: string }>> {
  return resolveStackName(new Resolver({ timeout: STACK_LOOKUP_MS, tries: 1 }), name, undefined, lastStackV6);
}

const stackLog = new Logger('PostgisHost');

export const stackServiceAddresses: StackAddresses = createStackResolver({
  resolve: resolveWithResolver,
  own: () => currentHostDenials().own,
  now: () => Date.now(),
  warn: (message) => stackLog.warn(message),
  info: (message) => stackLog.log(message),
});

/**
 * `new`: a connection being created or tested; every rule applies.
 * `saved`: an existing connection opened again. It keeps the promise
 * above: a host name that is blocked as written (localhost, a stack
 * service name) is left alone, and the own-address rule is not
 * applied to what a name resolves to. The loopback, link-local,
 * multicast and operator deny rules still are.
 */
export type HostCheckMode = 'new' | 'saved';

function answersAllowed(
  host: string,
  answers: ReadonlyArray<{ address: string }>,
  denials: HostDenials,
  mode: HostCheckMode,
  stack: ReadonlySet<string>,
): boolean {
  const allowedName = mode === 'saved' || denials.allowNames.has(host.toLowerCase());
  for (const answer of answers) {
    const address = answer.address.toLowerCase();
    const ip = unwrapIp(address) ?? address;
    if (isBlockedAddress(ip) || isDeniedAddress(ip, denials, allowedName)) {
      return false;
    }
    // Another container of this stack, reached by address. The
    // operator's allow list exempts this rule, never the loopback,
    // link-local or deny rules above.
    if (
      stack.has(ip) &&
      !(denials.allowNames.has(host.toLowerCase()) || denials.allowAddresses.has(ip))
    ) {
      return false;
    }
  }
  return true;
}

export type GuardedLookup = (
  hostname: string,
  options: unknown,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

/**
 * A DNS lookup for the socket itself. The addresses it checks are
 * the ones the socket then dials, so a name cannot answer one way for
 * the check and another way for the connection. When any answer is
 * refused the whole name is refused.
 */
export function guardedPostgisLookup(
  mode: HostCheckMode,
  lookup: HostLookup = defaultLookup,
  getDenials: () => HostDenials = currentHostDenials,
  stack: StackAddresses = defaultStack,
): GuardedLookup {
  return (rawHostname, options, callback) => {
    const hostname = normalizePostgisHost(rawHostname);
    const fail = (code: string, message: string) => {
      const err = new Error(message) as NodeJS.ErrnoException;
      err.code = code;
      callback(err, '');
    };
    void (async () => {
      const denials = getDenials();
      // The name itself, checked here as well as before the connection
      // so a saved name the operator blocks later stops too.
      const reason = postgisHostBlockReason(hostname, denials);
      if (reason !== null && (mode === 'new' || reason === 'denied')) {
        return fail('EHOSTREFUSED', REFUSAL);
      }
      let answers: ReadonlyArray<{ address: string; family?: number }>;
      try {
        answers = await lookup(hostname);
      } catch {
        return fail('ENOTFOUND', 'That host could not be resolved.');
      }
      if (answers.length === 0) {
        return fail('ENOTFOUND', 'That host could not be resolved.');
      }
      const known = await stack();
      if (known === null && mode === 'new') return fail('ESTACKPENDING', STACK_PENDING);
      if (!answersAllowed(hostname, answers, denials, mode, known ?? new Set())) {
        return fail('EHOSTREFUSED', REFUSAL);
      }
      const list = answers.map((a) => ({
        address: a.address,
        family: a.family ?? (a.address.includes(':') ? 6 : 4),
      }));
      const all =
        typeof options === 'object' &&
        options !== null &&
        (options as { all?: boolean }).all === true;
      if (all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    })();
  };
}

/**
 * The `stream` option for node-postgres. It returns a socket that
 * looks the host name up through `guardedPostgisLookup`. The host
 * option stays the name the user gave, so TLS still sends it as the
 * server name and `verify-full` still checks the certificate against
 * it. A host written as an address is dialed as is; a `new` address
 * was already classified, and a saved one is left alone.
 */
export function postgisGuardedStream(
  mode: HostCheckMode,
  host: string,
  lookup?: HostLookup,
  getDenials?: () => HostDenials,
  stack?: StackAddresses,
): () => net.Socket {
  return () => {
    const socket = new net.Socket();
    if (host.startsWith('/')) return socket;
    const isName = unwrapIp(normalizePostgisHost(host).toLowerCase()) === null;
    // A saved host that is blocked as written (localhost, a stack
    // service name) was working before the check existed. An operator
    // denial is not grandfathered.
    const reason = postgisHostBlockReason(host, (getDenials ?? currentHostDenials)());
    const skip = mode === 'saved' && reason !== null && reason !== 'denied';
    if (skip) return socket;
    const guarded = guardedPostgisLookup(mode, lookup, getDenials, stack);
    const connect = socket.connect.bind(socket) as (...args: unknown[]) => net.Socket;
    socket.connect = ((...args: unknown[]) => {
      if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'string') {
        if (!isName) {
          // An address: nothing to look up, but the same answer rules
          // hold, so a saved connection to a stack container's
          // address stops too.
          const port = args[0];
          const dialHost = args[1];
          const ip = unwrapIp(normalizePostgisHost(host).toLowerCase()) ?? '';
          const refuse = () => {
            const err = new Error(REFUSAL) as NodeJS.ErrnoException;
            err.code = 'EHOSTREFUSED';
            socket.destroy(err);
          };
          if (reason !== null) {
            process.nextTick(refuse);
            return socket;
          }
          void (async () => {
            const denials = (getDenials ?? currentHostDenials)();
            const set = await (stack ?? defaultStack)();
            if (set === null && mode === 'new') {
              const err = new Error(STACK_PENDING) as NodeJS.ErrnoException;
              err.code = 'ESTACKPENDING';
              return void socket.destroy(err);
            }
            if (!answersAllowed(host, [{ address: ip }], denials, mode, set ?? new Set())) return refuse();
            connect(port, dialHost);
          })();
          return socket;
        }
        return connect({ port: args[0], host: normalizePostgisHost(args[1]), lookup: guarded });
      }
      return connect(...args);
    }) as typeof socket.connect;
    return socket;
  };
}

const REFUSAL =
  "That host is not allowed. Use the database's own address. " +
  "Loopback, link-local, this portal's own services and addresses, " +
  'and hosts the operator has blocked are refused.';

/**
 * When a service item is saved, check the host only if it changed.
 * An unchanged host keeps working after an upgrade, including one
 * that would not be accepted for a brand-new connection.
 */
export async function assertPostgisHostOnSave(
  previous: unknown,
  next: unknown,
  lookup?: HostLookup,
): Promise<void> {
  const nextHost = readHost(next);
  if (nextHost === null) return;
  if (readProtocol(next) !== 'postgis_live' && readProtocol(previous) !== 'postgis_live') {
    // A service item that is not PostGIS Live. Host fields on other
    // protocols are not this check's problem.
    if (readProtocol(next) !== 'postgis_live') return;
  }
  if (readProtocol(next) !== 'postgis_live') return;
  const nextData = next as { port?: unknown; database?: unknown };
  if (typeof nextData.database === 'string') {
    // A save that leaves the host, port and database as they were is not refused for a failed lookup.
    const before = previous as { host?: unknown; port?: unknown; database?: unknown } | null;
    const unchanged =
      readProtocol(previous) === 'postgis_live' &&
      typeof before?.host === 'string' &&
      before.host.toLowerCase() === nextHost.toLowerCase() &&
      before.port === nextData.port &&
      before.database === nextData.database;
    await assertNotPortalDatabase(
      { host: nextHost, ...(typeof nextData.port === 'number' ? { port: nextData.port } : {}), database: nextData.database },
      lookup,
      undefined,
      unchanged ? 'allow' : 'refuse',
    );
  }
  const prevHost = readProtocol(previous) === 'postgis_live' ? readHost(previous) : null;
  if (prevHost !== null && prevHost.toLowerCase() === nextHost.toLowerCase()) return;
  await assertPostgisHost(nextHost, lookup);
}

function readProtocol(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const protocol = (data as { protocol?: unknown }).protocol;
  return typeof protocol === 'string' ? protocol : null;
}

function readHost(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const host = (data as { host?: unknown }).host;
  return typeof host === 'string' && host.trim().length > 0 ? host.trim() : null;
}

function unwrapIp(host: string): string | null {
  let value = host;
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (isIpv4(value)) return value;
  if (value.includes(':')) return canonicalIpv6(value);
  return null;
}

/**
 * The one spelling URL gives an IPv6 literal, so `0:0:0:0:0:0:0:1`
 * reads as `::1`, and a v4-mapped address in hex (`::ffff:7f00:1`)
 * comes back as its dotted IPv4 form. Without this the classifier
 * only knew a few spellings and the rest passed.
 */
function canonicalIpv6(value: string): string {
  const zoneless = value.split('%')[0] ?? value;
  let canonical: string;
  try {
    canonical = new URL(`http://[${zoneless}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return value;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return canonical;
}

function isIpv4(host: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
}

function isBlockedAddress(address: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true;
    return false;
  }
  const bare = address.toLowerCase();
  if (bare === '::1' || bare === '::') return true;
  // fe80::/10. The first group is fe80 through febf.
  const head = bare.split('%')[0]?.split(':')[0] ?? '';
  if (/^fe[89ab][0-9a-f]$/.test(head)) return true;
  // ff00::/8 multicast.
  if (/^ff[0-9a-f]{2}$/.test(head)) return true;
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(bare);
  if (dotted && dotted[1] && isBlockedAddress(dotted[1])) return true;
  return false;
}

/**
 * An SRID is interpolated into SQL (`ST_Transform(..., <srid>)`), so
 * it must be a plain positive integer. EPSG codes and PostGIS
 * spatial_ref_sys ids all fit well under the bound.
 */
export function isValidSrid(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 999_999
  );
}

/**
 * On save of a PostGIS Live service item, refuse a layer whose `srid`
 * is not a plain positive integer. The read path checks again, so a
 * row saved before this check cannot inject SQL either.
 */
export function assertPostgisLayersOnSave(next: unknown): void {
  if (readProtocol(next) !== 'postgis_live') return;
  const layers = (next as { layers?: unknown }).layers;
  if (!Array.isArray(layers)) return;
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    const srid = (layer as { srid?: unknown }).srid;
    // 0 (or null) is what PostGIS reports for a geometry column with
    // no declared SRID. It is not injectable and must not block saving
    // the rest of the item; reading that layer is refused instead.
    if (srid === undefined || srid === null || srid === 0) continue;
    if (!isValidSrid(srid)) {
      throw new BadRequestException('Each layer srid must be a positive whole number.');
    }
  }
}

const DATABASE_URL_KEYS = ['DATABASE_URL', 'SYSTEM_DATABASE_URL', 'MIGRATE_DATABASE_URL', 'OWNER_DATABASE_URL'] as const;

export const PORTAL_DATABASE_REFUSAL = "This is the portal's own database. Choose a different database.";

interface PortalDatabaseTarget {
  host: string;
  port: number;
  database: string;
}

/** The host, port and database name of each of the portal's own connection strings. */
export function portalDatabaseTargets(env: Record<string, string | undefined> = process.env): PortalDatabaseTarget[] {
  const out: PortalDatabaseTarget[] = [];
  for (const key of DATABASE_URL_KEYS) {
    const value = env[key];
    if (!value) continue;
    try {
      const u = new URL(value);
      const host = normalizePostgisHost(u.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
      const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
      if (host && database) out.push({ host, port: u.port ? Number(u.port) : 5432, database });
    } catch {
      // A value that is not a URL names nothing.
    }
  }
  return out;
}

/** The addresses a host names, or null when its name could not be resolved. */
async function addressesOf(host: string, lookup: HostLookup): Promise<Set<string> | null> {
  const name = normalizePostgisHost(host).toLowerCase().replace(/^\[|\]$/g, '');
  const literal = unwrapIp(name);
  if (literal !== null) return new Set([literal]);
  try {
    return new Set((await lookup(name)).map((a) => unwrapIp(a.address.toLowerCase()) ?? a.address.toLowerCase()));
  } catch {
    return null;
  }
}

export const HOST_UNRESOLVED_REFUSAL =
  'The server name could not be looked up just now, so it could not be checked. Try again in a moment.';

/**
 * Refuse a target that is the portal's own database: the same server (by name or by any address it
 * resolves to), the same port and the same database name. Other databases on that server are fine.
 *
 * When a name cannot be resolved the check cannot be made. A save or a test of a connection is then
 * refused with a "try again" message; with `whenUnresolved: 'allow'` (used for connections already
 * saved) the connection is left as it is, so a brief lookup failure never disables it.
 */
export async function assertNotPortalDatabase(
  target: { host: string; port?: number; database: string },
  lookup: HostLookup = defaultLookup,
  env: Record<string, string | undefined> = process.env,
  whenUnresolved: 'refuse' | 'allow' = 'refuse',
): Promise<void> {
  const own = portalDatabaseTargets(env).filter(
    (o) => o.database === target.database && o.port === (target.port && target.port > 0 ? target.port : 5432),
  );
  if (own.length === 0) return;
  const host = normalizePostgisHost(target.host).toLowerCase().replace(/^\[|\]$/g, '');
  if (own.some((o) => o.host === host)) throw new BadRequestException(PORTAL_DATABASE_REFUSAL);
  const mine = await addressesOf(host, lookup);
  let unresolved = mine === null;
  for (const o of own) {
    const theirs = await addressesOf(o.host, lookup);
    if (theirs === null) {
      unresolved = true;
      continue;
    }
    if (mine) for (const a of mine) if (theirs.has(a)) throw new BadRequestException(PORTAL_DATABASE_REFUSAL);
  }
  if (unresolved && whenUnresolved === 'refuse') throw new BadRequestException(HOST_UNRESOLVED_REFUSAL);
}

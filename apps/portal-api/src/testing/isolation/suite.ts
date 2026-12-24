// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The two-organization isolation suite, run once per tenancy mode by
// isolation.multi.pg.spec.ts and isolation.single.pg.spec.ts.
//
// Every route in routes.ts is probed according to its check. A route
// listed in known-gaps.ts for the mode must still fail (so the list
// shrinks when a gap is fixed); every other route must pass.

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import type { TenancyMode } from '../../common/tenancy.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { memoryS3Of } from '../memory-s3.js';
import { installQueryTripwire, type Tripwire } from '../query-tripwire.js';
import {
  changedTables,
  fingerprint,
  resetFingerprintPlan,
  type Fingerprint,
} from './fingerprint.js';
import {
  bootIsolationApp,
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type IsolationApp,
  type LockLogins,
} from './harness.js';
import { KNOWN_GAPS, type KnownGap } from './known-gaps.js';
import { DEFAULT_PARAMS, ROUTES, type Ref, type RouteEntry } from './routes.js';
import { api, orgId, seedTwoOrgs, setHostBase, type ApiResult, type Fixtures, type OrgFixture } from './seed.js';

export type Verdict = { ok: boolean; problems: string[] };

export type SuiteState = {
  mode: TenancyMode;
  app: IsolationApp;
  fx: Fixtures;
  pool: Pool;
  databaseUrl: string;
  /** Multi mode only: watches every org-context query on an org table. */
  tripwire?: Tripwire;
  /** True when the app routes requests to an org by their address. */
  hosts?: boolean;
  /** Multi mode: the app runs as the restricted logins (the database lock is on). */
  lock?: LockLogins;
};

/**
 * Multi mode runs with the database lock on: the app connects as the
 * restricted app login and does system work as the system login, as a
 * hosted install does. `ISOLATION_LOCK=0` runs it as the owner instead,
 * to tell a lock failure from any other.
 */
export function lockEnabled(mode: TenancyMode): boolean {
  return mode === 'multi' && process.env.ISOLATION_LOCK !== '0';
}

const is2xx = (s: number): boolean => s >= 200 && s < 300;

// ---------------------------------------------------------------- refs and requests

export function resolveRef(ref: Ref, victim: OrgFixture, caller: OrgFixture): string {
  if (ref.startsWith('=')) return ref.slice(1);
  if (ref.startsWith('own:')) return resolveRef(ref.slice(4), caller, caller);
  const fail = (): never => {
    throw new Error(`fixture "${ref}" is missing for org ${victim.key}`);
  };
  switch (ref) {
    case 'feature':
      return victim.featureIds[0] ?? fail();
    case 'publicFeature':
      return victim.publicFeatureIds[0] ?? fail();
    case 'group':
      return victim.groupId || fail();
    case 'thread':
      return victim.threadId ?? fail();
    case 'reply':
      return victim.replyId ?? fail();
    case 'drawing':
      return victim.drawingId ?? fail();
    case 'snapshot':
      return victim.snapshotId ?? fail();
    case 'apiKey':
      return victim.apiKeyId ?? fail();
    case 'attachment':
      return victim.attachmentId ?? fail();
    case 'trashFile':
      return victim.trashFileId || fail();
    case 'notification':
      return victim.notificationId || fail();
    case 'attachmentKey':
      return victim.attachmentKey || fail();
    case 'orgId':
      return victim.orgId || fail();
    default:
      break;
  }
  if (ref.startsWith('job:')) return victim.jobs[ref.slice(4)] ?? fail();
  if (ref.startsWith('user:')) return victim.users[ref.slice(5) as 'admin']?.id ?? fail();
  return victim.items[ref] ?? fail();
}

/** The same ref for the org's public twin (public item, public feature). */
/** The same ref for the org's `org` access twin (visible to its own members). */
function orgTwin(ref: Ref): Ref {
  return ref.replace(/:private$/, ':org');
}

function publicTwin(ref: Ref): Ref {
  if (ref === 'feature') return 'publicFeature';
  return ref.replace(/:private$/, ':public');
}

function twinOf(ref: Ref, opts: { publicTwin?: boolean; orgTwin?: boolean }): Ref {
  if (opts.publicTwin) return publicTwin(ref);
  if (opts.orgTwin) return orgTwin(ref);
  return ref;
}

export type BuiltRequest = { method: string; path: string; body: unknown };

export function buildRequest(
  key: string,
  entry: RouteEntry,
  victim: OrgFixture,
  caller: OrgFixture,
  opts: { publicTwin?: boolean; orgTwin?: boolean } = {},
): BuiltRequest {
  const [method, template] = key.split(' ') as [string, string];
  const refFor = (name: string): Ref => {
    const ref = entry.params?.[name] ?? DEFAULT_PARAMS[name] ?? `=${name}`;
    return twinOf(ref, opts);
  };
  let path = template
    .replace(/\/\*$/, '/x')
    .replace(/(?<=\/):([A-Za-z]+)/g, (_m, name: string) =>
      encodeURIComponent(resolveRef(refFor(name), victim, caller)),
    );
  const q = new URLSearchParams();
  for (const [k, ref] of Object.entries(entry.query ?? {})) {
    q.set(k, resolveRef(twinOf(ref, opts), victim, caller));
  }
  if ([...q.keys()].length > 0) path += `?${q.toString()}`;
  const body = entry.body
    ? entry.body(victim, caller)
    : method === 'GET' || method === 'DELETE'
      ? undefined
      : {};
  return { method, path, body };
}

/** Victim secrets in a response, leaving out any the request itself carried. */
export function leakedSecrets(res: ApiResult, req: BuiltRequest, victim: OrgFixture): string[] {
  const sent = req.path + JSON.stringify(req.body ?? '');
  return victim.secrets.filter((s) => res.text.includes(s) && !sent.includes(s));
}

/** A's public item ids in a response, leaving out any the request itself carried. */
export function listedPublicIds(res: ApiResult, req: BuiltRequest, victim: OrgFixture): string[] {
  const sent = req.path + JSON.stringify(req.body ?? '');
  return victim.publicIds.filter((id) => res.text.includes(id) && !sent.includes(id));
}

const short = (r: ApiResult): string => `${r.status} ${r.text.slice(0, 160).replace(/\s+/g, ' ')}`;

// ---------------------------------------------------------------- checks

async function snapshot(state: SuiteState): Promise<Fingerprint> {
  return fingerprint(state.pool, state.fx.A.orgId);
}

async function call(
  state: SuiteState,
  who: { token: string } | null,
  req: BuiltRequest,
): Promise<ApiResult> {
  return api(state.app.baseUrl, who, req.method, req.path, req.body);
}

export async function runCheck(state: SuiteState, key: string, base: RouteEntry): Promise<Verdict> {
  const { fx, mode } = state;
  const entry: RouteEntry =
    mode === 'single' && base.single
      ? { ...base, ...base.single }
      : state.hosts && base.hosts
        ? { ...base, ...base.hosts }
        : base;
  const A = fx.A;
  const B = fx.B;
  const problems: string[] = [];
  const req = buildRequest(key, entry, A, B);

  switch (entry.check) {
    case 'read': {
      const r = await call(state, B.users.admin, req);
      const expect = entry.expect ?? [404];
      if (!expect.includes(r.status))
        problems.push(`B with A's ids: expected ${expect.join('/')}, got ${short(r)}`);
      const leaks = leakedSecrets(r, req, A);
      if (leaks.length) problems.push(`B saw A's data: ${leaks.join(', ')}`);
      await missingTwinProbe(state, req, r, problems);
      await controlCall(state, entry, req, problems);
      await orgTwinProbe(state, key, entry, req, problems);
      break;
    }
    case 'write': {
      const before = await snapshot(state);
      const r = await call(state, B.users.admin, req);
      const after = await snapshot(state);
      const expect = entry.expect ?? [404];
      if (!expect.includes(r.status))
        problems.push(`B with A's ids: expected ${expect.join('/')}, got ${short(r)}`);
      const changed = changedTables(before, after);
      if (changed.length) problems.push(`A's rows changed: ${changed.join(', ')}`);
      const leaks = leakedSecrets(r, req, A);
      if (leaks.length) problems.push(`B saw A's data: ${leaks.join(', ')}`);
      await missingTwinProbe(state, req, r, problems);
      await orgTwinProbe(state, key, entry, req, problems);
      break;
    }
    case 'list':
    case 'none':
    case 'own': {
      const before = entry.check === 'own' ? await snapshot(state) : undefined;
      const r = await call(state, B.users.admin, req);
      const expect = entry.expect ?? [200, 201, 204];
      if (!expect.includes(r.status))
        problems.push(`B: expected ${expect.join('/')}, got ${short(r)}`);
      const leaks = leakedSecrets(r, req, A);
      if (leaks.length) problems.push(`B saw A's data: ${leaks.join(', ')}`);
      // In multi mode a list holds only the caller's own org's items:
      // A's public items stay readable by id but never appear in B's
      // lists, counts or searches.
      if (entry.check === 'list' && mode === 'multi') {
        const listed = listedPublicIds(r, req, A);
        if (listed.length) problems.push(`B's list holds A's public items: ${listed.join(', ')}`);
      }
      if (before) {
        const changed = changedTables(before, await snapshot(state));
        if (changed.length) problems.push(`A's rows changed: ${changed.join(', ')}`);
      }
      break;
    }
    case 'public': {
      const before = req.method === 'GET' ? undefined : await snapshot(state);
      for (const [who, label] of [
        [null, 'anonymous'],
        [B.users.admin, 'B'],
      ] as const) {
        const r = await call(state, who, req);
        const expect = entry.expect ?? [404];
        if (!expect.includes(r.status)) {
          problems.push(
            `${label} with A's private ids: expected ${expect.join('/')}, got ${short(r)}`,
          );
        }
        const leaks = leakedSecrets(r, req, A);
        if (leaks.length) problems.push(`${label} saw A's data: ${leaks.join(', ')}`);
      }
      if (before) {
        const changed = changedTables(before, await snapshot(state));
        if (changed.length) problems.push(`A's rows changed: ${changed.join(', ')}`);
      }
      if (entry.control !== 'skip') {
        const twin = buildRequest(key, entry, A, B, { publicTwin: true });
        const r = await call(state, null, twin);
        const ok = entry.control ?? [200, 201, 204];
        if (!ok.includes(r.status))
          problems.push(
            `control (anonymous, A's public ids): expected ${ok.join('/')}, got ${short(r)}`,
          );
      }
      break;
    }
    case 'public-list': {
      const { method, path, body } = req;
      const withOrg = (slug: string): string =>
        `${path}${path.includes('?') ? '&' : '?'}org=${encodeURIComponent(slug)}`;
      const noOrg = await api(state.app.baseUrl, null, method, path, body);
      // Fail closed: a list that names no org answers 404 in multi mode.
      const names = (r: ApiResult): boolean =>
        [...Object.values(A.items), ...Object.values(B.items)].some((id) => r.text.includes(id));
      // Routed by address, a call with no ?org= is about the org of its
      // address, which the harness sets to org A for a signed-out call.
      if (state.hosts) {
        if (!is2xx(noOrg.status)) problems.push(`no ?org= at A's address: expected 2xx, got ${short(noOrg)}`);
        const bIds = Object.values(B.items).filter((id) => noOrg.text.includes(id));
        if (bIds.length) problems.push(`no ?org= at A's address saw B's items: ${bIds.join(', ')}`);
      } else if (mode === 'multi' && noOrg.status !== 404) {
        problems.push(`no ?org= in multi mode: expected 404, got ${short(noOrg)}`);
      }
      if (mode === 'single' && !is2xx(noOrg.status))
        problems.push(`no ?org= in single mode: expected 2xx, got ${short(noOrg)}`);
      const unknown = await api(state.app.baseUrl, null, method, withOrg('no-such-org'), body);
      if (unknown.status !== 404 && !(is2xx(unknown.status) && !names(unknown))) {
        problems.push(`unknown ?org=: expected 404 or nothing, got ${short(unknown)}`);
      }
      for (const [who, label] of [
        [null, 'anonymous'],
        [B.users.admin, 'B'],
      ] as const) {
        const r = await api(state.app.baseUrl, who, method, withOrg(A.slug), body);
        // Routed by address, B's own address does not serve A's list.
        if (state.hosts && who !== null) {
          if (r.status !== 404) problems.push(`${label} at B's address with ?org=<A>: expected 404, got ${short(r)}`);
          continue;
        }
        if (!is2xx(r.status))
          problems.push(`${label} with ?org=<A>: expected 2xx, got ${short(r)}`);
        const leaks = A.secrets.filter((s) => r.text.includes(s));
        if (leaks.length)
          problems.push(`${label} with ?org=<A> saw A's non-public data: ${leaks.join(', ')}`);
        // Every org-named list holds that org's items only, in both
        // modes: B's items, public ones included, never appear.
        const bIds = Object.values(B.items).filter((id) => r.text.includes(id));
        if (bIds.length) problems.push(`${label} with ?org=<A> saw B's items: ${bIds.join(', ')}`);
      }
      break;
    }
    case 'operator': {
      const opId = orgId('OP');
      const expectRefused = mode === 'multi' ? [A.users.admin, B.users.admin] : [B.users.admin];
      for (const who of expectRefused) {
        const r = await call(state, who, req);
        if (r.status !== 403) problems.push(`${who.username}: expected 403, got ${short(r)}`);
      }
      // The operator's own call is made for reads only: a write would
      // really run (a backup, maintenance mode).
      if (req.method === 'GET') {
        const operator = mode === 'multi' ? fx.OP.users.admin : A.users.admin;
        const r = await call(state, operator, req);
        if (r.status === 401 || r.status === 403) {
          problems.push(`operator admin was refused: ${short(r)}`);
        }
      }
      // With no operator named, the guard refuses everyone before the
      // handler runs, so writes are safe to try here.
      if (mode === 'multi') {
        const saved = process.env.GRATIS_OPERATOR_ORG_ID;
        delete process.env.GRATIS_OPERATOR_ORG_ID;
        try {
          const unset = await call(state, fx.OP.users.admin, req);
          if (unset.status !== 403) {
            problems.push(`operator id unset: expected 403 for everyone, got ${short(unset)}`);
          }
        } finally {
          process.env.GRATIS_OPERATOR_ORG_ID = saved ?? opId;
        }
      }
      break;
    }
    case 'legacy': {
      const before = req.method === 'GET' ? undefined : await snapshot(state);
      const callers = mode === 'multi' ? [B.users.admin, A.users.admin] : [B.users.admin];
      const expect = entry.expect ?? [404];
      for (const who of callers) {
        const r = await call(state, who, req);
        if (!expect.includes(r.status)) {
          problems.push(`${who.username}: expected ${expect.join('/')}, got ${short(r)}`);
        }
      }
      if (before) {
        const changed = changedTables(before, await snapshot(state));
        if (changed.length) problems.push(`A's rows changed: ${changed.join(', ')}`);
      }
      break;
    }
    case 'skip':
      break;
  }
  return { ok: problems.length === 0, problems };
}

/**
 * The same probe against A's `org` access item, which every member of
 * A may read: org-wide visibility must not reach another org.
 */
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A body with ids and the request id taken out, for comparing two answers. */
function normalizedBody(text: string): string {
  return text.replace(/"requestId":"[^"]*"/g, '"requestId":""').replace(UUID_IN_TEXT, '<id>');
}

/**
 * 404 parity: B's answer for A's id must be the answer for an id
 * that does not exist (same status, same body once ids are taken
 * out), so the answer does not tell B that the id is in use. For
 * reads and writes whose path names an id; B's own ids stay.
 */
async function missingTwinProbe(
  state: SuiteState,
  req: BuiltRequest,
  got: ApiResult,
  problems: string[],
): Promise<void> {
  if (got.status !== 404) return;
  const own = new Set<string>([
    ...Object.values(state.fx.B.items),
    state.fx.B.groupId,
    state.fx.B.orgId,
    ...Object.values(state.fx.B.users).map((u) => u.id),
  ]);
  const [pathPart, query] = req.path.split('?', 2) as [string, string | undefined];
  const twinPath = pathPart.replace(UUID_IN_TEXT, (id) => (own.has(id) ? id : randomUUID()));
  if (twinPath === pathPart) return;
  const twin = { ...req, path: query === undefined ? twinPath : `${twinPath}?${query}` };
  const r = await call(state, state.fx.B.users.admin, twin);
  if (r.status !== got.status || normalizedBody(r.text) !== normalizedBody(got.text)) {
    problems.push(`B with A's id answered differently from a missing id: ${short(got)} vs ${short(r)}`);
  }
}

async function orgTwinProbe(
  state: SuiteState,
  key: string,
  entry: RouteEntry,
  req: BuiltRequest,
  problems: string[],
): Promise<void> {
  const { A, B } = state.fx;
  let twin: BuiltRequest;
  try {
    twin = buildRequest(key, entry, A, B, { orgTwin: true });
  } catch {
    return; // no org-access twin of this fixture
  }
  if (twin.path === req.path) return;
  const before = req.method === 'GET' ? undefined : await snapshot(state);
  const r = await call(state, B.users.admin, twin);
  const expect = entry.expect ?? [404];
  if (!expect.includes(r.status)) {
    problems.push(`B with A's org-access ids: expected ${expect.join('/')}, got ${short(r)}`);
  }
  const leaks = leakedSecrets(r, twin, A);
  if (leaks.length) problems.push(`B saw A's data through an org-access item: ${leaks.join(', ')}`);
  if (before) {
    const changed = changedTables(before, await snapshot(state));
    if (changed.length)
      problems.push(`A's rows changed through an org-access item: ${changed.join(', ')}`);
  }
}

async function controlCall(
  state: SuiteState,
  entry: RouteEntry,
  req: BuiltRequest,
  problems: string[],
): Promise<void> {
  if (entry.control === 'skip') return;
  const r = await call(state, state.fx.A.users.admin, req);
  const ok = entry.control ?? [200, 201, 204];
  if (!ok.includes(r.status))
    problems.push(`control (A's admin, own ids): expected ${ok.join('/')}, got ${short(r)}`);
}

// ---------------------------------------------------------------- suite

export function gapFor(mode: TenancyMode, key: string): KnownGap | undefined {
  const gap = KNOWN_GAPS[key];
  return gap && gap.modes.includes(mode) ? gap : undefined;
}

/** Assert a verdict against the known gaps for the mode. */
export function expectVerdict(mode: TenancyMode, key: string, v: Verdict): void {
  const gap = gapFor(mode, key);
  if (gap) {
    if (v.ok) {
      throw new Error(
        `${key} now passes in ${mode} mode. Remove it from known-gaps.ts (${gap.area}: ${gap.note}).`,
      );
    }
    return;
  }
  if (!v.ok) throw new Error(`${key} (${mode}):\n  ${v.problems.join('\n  ')}`);
}

/** Base domain the host-routed run of the suite uses. */
export const SUITE_BASE_DOMAIN = 'cloud.test';

export async function startSuite(
  mode: TenancyMode,
  baseUrl: string,
  opts: { hosts?: boolean; baseDomain?: string; tenantScheme?: 'http' | 'https' } = {},
): Promise<SuiteState> {
  const name = suiteDatabaseName(mode, opts.hosts === true);
  await dropStaleSuiteDatabases(baseUrl);
  const databaseUrl = await createMigratedDatabase(baseUrl, name);
  resetFingerprintPlan();
  const baseDomain = opts.hosts ? (opts.baseDomain ?? SUITE_BASE_DOMAIN) : undefined;
  setHostBase(baseDomain, baseDomain === undefined ? undefined : 'iso-a');
  const lock = lockEnabled(mode) ? createLockLogins(baseUrl, name) : undefined;
  const app = await bootIsolationApp({
    mode,
    databaseUrl: lock?.appUrl ?? databaseUrl,
    systemDatabaseUrl: lock?.systemUrl,
    operatorOrgId: mode === 'multi' ? orgId('OP') : undefined,
    baseDomain,
    tenantScheme: opts.tenantScheme,
  });
  // Before seeding, so the queries the seeding calls make are watched too.
  const tripwire =
    mode === 'multi'
      ? installQueryTripwire(app.app.get(PrismaService) as unknown as Record<string, unknown>)
      : undefined;
  const fx = await seedTwoOrgs(databaseUrl, app.baseUrl, app.realm);
  // The bytes of each org's seeded attachment, which its trashed file points at too.
  for (const o of [fx.A, fx.B]) {
    memoryS3Of(app.app.get(StorageService)).put(`feature-attachment/${o.attachmentKey}`, 'trash-bytes', 'text/plain');
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  return {
    mode,
    app,
    fx,
    pool,
    databaseUrl,
    hosts: opts.hosts === true,
    ...(tripwire ? { tripwire } : {}),
    ...(lock ? { lock } : {}),
  };
}

/**
 * One database per Jest worker. The name used to be fixed per mode, so
 * imported-invite.pg.spec.ts and isolation.multi.pg.spec.ts (and the two
 * hosts suites) ran side by side on the same database: each one's
 * `DROP DATABASE ... WITH (FORCE)` and CREATE destroyed the other's, and
 * the server ended connections that belonged to a test that was running
 * (57P01, empty rows). A worker runs one spec file at a time, so its pid
 * keeps the name unique and still lets stopSuite find it.
 */
function suiteDatabaseName(mode: TenancyMode, hosts: boolean): string {
  return `gg_isolation_${mode}${hosts ? '_hosts' : ''}_${process.pid}`;
}

/**
 * Databases and logins a killed run left behind (Ctrl-C, a timeout, an
 * out-of-memory kill never reached stopSuite). Only a database with no
 * session at all, whose worker pid is also gone, is dropped. A live
 * suite holds connections for its whole life, so "no sessions" is the
 * signal that holds across containers sharing one server (a pid means
 * nothing in another pid namespace). The drop has no FORCE: if a
 * session appears between the check and the drop, the drop fails and
 * the database is left alone. Best effort: a failure here must not
 * fail the run.
 */
async function dropStaleSuiteDatabases(baseUrl: string): Promise<void> {
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  admin.on('error', () => undefined);
  try {
    const { rows } = await admin.query<{ datname: string }>(
      `SELECT d.datname FROM pg_database d
       WHERE d.datname ~ '^gg_isolation_(single|multi)(_hosts)?_[0-9]+(_tpl)?$'
         AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)`,
    );
    for (const { datname } of rows) {
      const base = datname.replace(/_tpl$/, ''); // the stand-in's template database
      const pid = Number(base.slice(base.lastIndexOf('_') + 1));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === 'EPERM';
      }
      if (alive) continue;
      try {
        if (datname !== base) await admin.query(`ALTER DATABASE ${datname} WITH IS_TEMPLATE false`);
        await admin.query(`DROP DATABASE IF EXISTS ${datname}`);
      } catch {
        continue; // gained a session, or is being dropped: leave it
      }
      for (const role of [
        `${base}_app`.slice(0, 40),
        `${base}_sys`.slice(0, 40),
        `${base}_adm`.slice(0, 40),
        `${base}_own`.slice(0, 40),
        `${base}_az`.slice(0, 40),
        `${base}_grp`.slice(0, 40),
      ]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      }
    }
  } catch {
    /* best effort */
  } finally {
    await admin.end().catch(() => undefined);
  }
}

export async function stopSuite(
  state: SuiteState | undefined,
  baseUrl: string,
  mode: TenancyMode,
  opts: { hosts?: boolean } = {},
): Promise<void> {
  await state?.pool.end();
  await state?.app.close();
  setHostBase(undefined);
  await dropDatabase(baseUrl, suiteDatabaseName(mode, opts.hosts === true));
  if (state?.lock) await dropLockLogins(baseUrl, state.lock);
}

/** Routes in the order the suite probes them: reads, then writes, deletes last. */
export function probeOrder(): Array<[string, RouteEntry]> {
  const rank = (k: string): number => (k.startsWith('GET ') ? 0 : k.startsWith('DELETE ') ? 2 : 1);
  return Object.entries(ROUTES)
    .filter(([, e]) => e.check !== 'skip')
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

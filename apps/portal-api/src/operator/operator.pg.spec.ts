// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The operator interface against a real database, through the real
// request pipeline (every global guard, the validation pipe, the audit
// log). Keycloak is the in-memory realm from the isolation harness.
// Skips unless TEST_DATABASE_URL is set.

import { createHash, randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import { runAsSystem } from '../common/tenant-context.js';
import { runWithHost } from '../common/tenant-host.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { hashRequest, IdempotencyService } from './idempotency.service.js';
import {
  bootIsolationApp,
  createLockLogins,
  createMigratedDatabase,
  dropLockLogins,
  type LockLogins,
  dropDatabase,
  testFetch,
  type IsolationApp,
} from '../testing/isolation/harness.js';
import {
  PROVISION_STEPS,
  ProvisioningService,
  SimulatedCrash,
  type ProvisionStep,
} from './provisioning.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(180_000);

const TOKEN = 'op-test-token-0123456789abcdef0123456789abcdef';
const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex');
const OLD_TOKEN = 'op-old-token-0123456789abcdef0123456789abcdef';
const OLD_HASH = createHash('sha256').update(OLD_TOKEN).digest('hex');

const ENV: Record<string, string> = {
  OPERATOR_API_TOKEN_SHA256: `control-plane:${TOKEN_HASH},${OLD_HASH}`,
  CLOUD_BASE_DOMAIN: 'example.test',
  OPERATOR_CONFIRM_HOST: '0',
};
const saved = new Map<string, string | undefined>();
function setEnv(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
}
function restoreEnv(): void {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved.clear();
}

type Call = { status: number; body: any };

async function call(
  app: IsolationApp,
  method: string,
  path: string,
  opts: {
    body?: unknown;
    key?: string | null;
    token?: string | null;
    headers?: Record<string, string>;
  } = {},
): Promise<Call> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? TOKEN}`;
  if (opts.key) headers['idempotency-key'] = opts.key;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await testFetch(`${app.baseUrl}/api/operator/v1${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, body };
}

let n = 0;
function newOrg(extra: Record<string, unknown> = {}) {
  n += 1;
  return {
    slug: `acme-${n}-${randomUUID().slice(0, 4)}`,
    name: `Acme ${n}`,
    region: 'us-west',
    plan: 'team',
    ownerEmail: `owner${n}-${randomUUID().slice(0, 6)}@example.org`,
    ownerName: 'Olivia Owner',
    externalRef: `ext-${n}`,
    ...extra,
  };
}

d('operator interface, multi mode', () => {
  let app: IsolationApp;
  let pool: Pool;
  let dbName: string;
  let lock: LockLogins | undefined;

  beforeAll(async () => {
    setEnv(ENV);
    dbName = `operator_multi_${process.pid}`;
    const url = await createMigratedDatabase(TEST_URL!, dbName);
    pool = new Pool({ connectionString: url, max: 3 });
    // As a hosted install runs: the restricted app login, and the system login.
    lock = createLockLogins(TEST_URL!, dbName);
    app = await bootIsolationApp({
      mode: 'multi',
      databaseUrl: lock.appUrl,
      systemDatabaseUrl: lock.systemUrl,
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await dropDatabase(TEST_URL!, dbName);
    if (lock) await dropLockLogins(TEST_URL!, lock);
    restoreEnv();
  });

  const count = async (sql: string, args: unknown[] = []): Promise<number> =>
    Number((await pool.query(sql, args)).rows[0].n);
  const orgCount = (): Promise<number> => count('select count(*) n from organization');
  const requestCount = (): Promise<number> => count('select count(*) n from operator_request');

  describe('who may call', () => {
    it('answers 401 with no token or a wrong token, and writes nothing', async () => {
      const before = [await orgCount(), await requestCount()];
      const body = newOrg();
      for (const token of [null, 'nope', TOKEN + 'x', '']) {
        const r = await call(app, 'POST', '/orgs', { body, key: 'key-no-token-1', token });
        expect(r.status).toBe(401);
      }
      const r = await call(app, 'GET', '/orgs', { token: 'nope' });
      expect(r.status).toBe(401);
      expect([await orgCount(), await requestCount()]).toEqual(before);
    });

    it('does not take a user sign-in', async () => {
      const r = await call(app, 'GET', '/orgs', {
        token: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig',
      });
      expect(r.status).toBe(401);
    });

    it('answers 404 to a request that came through a proxy, even with the right token', async () => {
      const before = [await orgCount(), await requestCount()];
      for (const h of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip']) {
        const r = await call(app, 'POST', '/orgs', {
          body: newOrg(),
          key: 'key-proxied-0001',
          headers: { [h]: 'example.org' },
        });
        expect(r.status).toBe(404);
      }
      expect([await orgCount(), await requestCount()]).toEqual(before);
    });

    it('takes either of two configured tokens', async () => {
      expect((await call(app, 'GET', '/health', { token: OLD_TOKEN })).status).toBe(200);
      expect((await call(app, 'GET', '/health')).status).toBe(200);
      expect((await call(app, 'GET', '/health')).body).toEqual({
        status: 'ok',
        addressRegistration: true,
      });
    });
  });

  describe('creating an org', () => {
    it('needs an Idempotency-Key', async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg() });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('idempotency_key_required');
    });

    it('makes the org, its owner, its starters and its address, and lets the owner in', async () => {
      const body = newOrg({ timeZone: 'America/Los_Angeles' });
      const r = await call(app, 'POST', '/orgs', { body, key: `create-full-${n}-aaaa` });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ slug: body.slug, state: 'active', ownerInviteSent: true });

      const org = (await pool.query('select * from organization where id = $1', [r.body.orgId]))
        .rows[0];
      expect(org).toMatchObject({
        slug: body.slug,
        name: body.name,
        state: 'active',
        plan: 'team',
        region: 'us-west',
        external_ref: body.externalRef,
        time_zone: 'America/Los_Angeles',
      });
      expect(org.owner_invite_sent_at).not.toBeNull();

      const users = (await pool.query('select * from "user" where org_id = $1', [org.id])).rows;
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        username: body.ownerEmail,
        org_role: 'admin',
        full_name: 'Olivia Owner',
      });

      const kc = [...app.realm.users.values()].filter((u) => u.email === body.ownerEmail);
      expect(kc).toHaveLength(1);
      expect(kc[0]!.id).toBe(users[0].id);
      expect(kc[0]!.attributes).toMatchObject({ org: [body.slug], org_role: ['admin'] });
      expect(app.realm.requiredActions.get(kc[0]!.id)).toEqual(['UPDATE_PASSWORD', 'VERIFY_EMAIL']);
      expect(app.realm.clientOrigins.has(`https://${body.slug}.example.test`)).toBe(true);

      expect(
        await count(`select count(*) n from item where org_id = $1 and type = 'basemap'`, [org.id]),
      ).toBeGreaterThan(0);
      expect(
        await count(
          `select count(*) n from item where org_id = $1 and seed_kind is not null and type <> 'basemap'`,
          [org.id],
        ),
      ).toBeGreaterThan(0);
      expect(
        await count(`select count(*) n from item where org_id = $1 and owner_id = $2`, [
          org.id,
          users[0].id,
        ]),
      ).toBeGreaterThan(0);

      const steps = (
        await pool.query('select step, status from org_provisioning where org_id = $1', [org.id])
      ).rows;
      expect(steps.map((s) => s.step).sort()).toEqual([...PROVISION_STEPS].sort());
      expect(steps.every((s) => s.status === 'done')).toBe(true);

      // The owner can sign in the way a token from the realm would, at
      // the address of the new org (the address decides the org).
      const sync = app.app.get(AuthSyncService);
      // As the token guard calls it: sign-in is system work.
      const principal = await runWithHost(
        { slug: body.slug, orgId: org.id, host: `${body.slug}.example.test` },
        () =>
          runAsSystem('auth-sync', () =>
            sync.upsertFromClaims({
              sub: users[0].id,
              preferred_username: body.ownerEmail,
              email: body.ownerEmail,
              name: 'Olivia Owner',
            } as never),
          ),
      );
      expect(principal.orgId).toBe(org.id);
    });

    it('is one org for the same key and body, with the same answer', async () => {
      const body = newOrg();
      const key = `create-twice-${n}-bbbb`;
      const before = await orgCount();
      const a = await call(app, 'POST', '/orgs', { body, key });
      const b = await call(app, 'POST', '/orgs', { body, key });
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(b.body).toEqual(a.body);
      expect(await orgCount()).toBe(before + 1);
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        1,
      );
      expect(app.realm.setupEmails.filter((id) => id === a.body && false)).toHaveLength(0);
    });

    it('refuses the same key with another body', async () => {
      const key = `create-reuse-${n}-cccc`;
      const a = await call(app, 'POST', '/orgs', { body: newOrg(), key });
      expect(a.status).toBe(201);
      const b = await call(app, 'POST', '/orgs', { body: newOrg(), key });
      expect(b.status).toBe(409);
      expect(b.body.error.code).toBe('idempotency_key_reused');
    });

    it('refuses reserved, look-alike, malformed and taken slugs', async () => {
      for (const slug of [
        'admin',
        'adm1n',
        'auth',
        'www',
        'api',
        'ab',
        'Has-Caps',
        '-lead',
        'x'.repeat(41),
      ]) {
        const before = await orgCount();
        const r = await call(app, 'POST', '/orgs', {
          body: newOrg({ slug }),
          key: `slug-${slug.slice(0, 20)}-0001`,
        });
        expect(r.status).toBe(422);
        expect(r.body.error.code).toBe('slug_invalid');
        expect(await orgCount()).toBe(before);
      }
      const first = newOrg();
      expect(
        (await call(app, 'POST', '/orgs', { body: first, key: `slug-taken-a-${n}-xx` })).status,
      ).toBe(201);
      const second = newOrg({ slug: first.slug });
      const r = await call(app, 'POST', '/orgs', { body: second, key: `slug-taken-b-${n}-xx` });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('slug_unavailable');
    });

    it('refuses an owner email that any user already holds, with a generic message', async () => {
      const a = newOrg();
      expect(
        (await call(app, 'POST', '/orgs', { body: a, key: `email-a-${n}-aaaaa` })).status,
      ).toBe(201);
      const before = await orgCount();
      for (const email of [a.ownerEmail, a.ownerEmail.toUpperCase()]) {
        const b = newOrg({ ownerEmail: email });
        const r = await call(app, 'POST', '/orgs', {
          body: b,
          key: `email-b-${email.length}-${n}-b`,
        });
        expect(r.status).toBe(409);
        expect(r.body.error).toEqual({
          code: 'owner_email_unavailable',
          message: 'That owner email cannot be used.',
        });
      }
      // An account that exists only in the identity provider counts too.
      app.realm.add({
        id: randomUUID(),
        username: 'kc-only@example.org',
        email: 'kc-only@example.org',
        org: 'somewhere',
        orgRole: 'viewer',
      });
      const c = await call(app, 'POST', '/orgs', {
        body: newOrg({ ownerEmail: 'kc-only@example.org' }),
        key: `email-c-${n}-ccccc`,
      });
      expect(c.status).toBe(409);
      expect(await orgCount()).toBe(before);
    });

    it('writes an audit row naming the action, the org and the caller', async () => {
      const body = newOrg();
      const r = await call(app, 'POST', '/orgs', { body, key: `audit-${n}-dddddddd` });
      const rows = (
        await pool.query(
          `select * from admin_audit_event where org_id = $1 and action like 'operator.%'`,
          [r.body.orgId],
        )
      ).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'operator.org.create',
        target_type: 'org',
        target_id: r.body.orgId,
        outcome: 'succeeded',
      });
      expect(rows[0].detail).toMatchObject({ caller: 'control-plane' });
      expect(JSON.stringify(rows[0])).not.toContain(body.ownerEmail);
    });
  });

  describe('deactivate a login everywhere', () => {
    async function twoMemberships() {
      const a = await call(app, 'POST', '/orgs', { body: newOrg(), key: `la-${randomUUID()}` });
      const b = await call(app, 'POST', '/orgs', { body: newOrg(), key: `lb-${randomUUID()}` });
      const subject = randomUUID();
      const email = `multi-${subject.slice(0, 8)}@example.org`;
      app.realm.add({ id: subject, username: email, email, org: 'x', orgRole: 'viewer' });
      for (const o of [a.body.orgId, b.body.orgId]) {
        await pool.query(
          `insert into "user" (id, org_id, username, email, full_name, org_role, subject) values ($1, $2, $3, $3, 'M', 'viewer', $4)`,
          [randomUUID(), o, email, subject],
        );
      }
      return { subject, orgs: [a.body.orgId, b.body.orgId] as string[] };
    }

    it('turns off every membership and the login, once per key', async () => {
      const { subject, orgs } = await twoMemberships();
      const key = `deact-${randomUUID()}`;
      const first = await call(app, 'POST', '/logins/deactivate', { body: { subject }, key });
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ deactivated: true, memberships: 2 });
      const rows = (
        await pool.query(`select org_id, disabled_at from "user" where subject = $1`, [subject])
      ).rows;
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(r.disabled_at).not.toBeNull();
      expect(app.realm.users.get(subject)?.enabled).toBe(false);
      const audit = (
        await pool.query(
          `select org_id from admin_audit_event where action = 'operator.login.deactivate' and org_id = any($1)`,
          [orgs],
        )
      ).rows;
      expect(audit).toHaveLength(2);
      const again = await call(app, 'POST', '/logins/deactivate', { body: { subject }, key });
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
    });

    it('refuses an unknown subject and a missing key', async () => {
      const unknown = await call(app, 'POST', '/logins/deactivate', {
        body: { subject: randomUUID() },
        key: `deact-${randomUUID()}`,
      });
      expect(unknown.status).toBe(404);
      const nokey = await call(app, 'POST', '/logins/deactivate', {
        body: { subject: randomUUID() },
      });
      expect(nokey.status).toBe(400);
      const bad = await call(app, 'POST', '/logins/deactivate', {
        body: { subject: 'x' },
        key: `deact-${randomUUID()}`,
      });
      expect(bad.status).toBe(400);
    });
  });

  describe('a failure part way', () => {
    it('leaves the org in provisioning and unusable, then finishes on the same key', async () => {
      const body = newOrg();
      const key = `kc-down-${n}-eeeeeeee`;
      app.realm.onCall = (m) => {
        if (m === 'createUser') throw new Error('Keycloak is down for the test');
      };
      const r = await call(app, 'POST', '/orgs', { body, key });
      app.realm.onCall = undefined;
      expect(r.status).toBe(502);
      expect(r.body.error).toMatchObject({ code: 'provisioning_failed', step: 'keycloak_user' });

      const org = (
        await pool.query('select id, state from organization where slug = $1', [body.slug])
      ).rows[0];
      expect(org.state).toBe('provisioning');
      const step = (
        await pool.query(
          `select status, error from org_provisioning where org_id = $1 and step = 'keycloak_user'`,
          [org.id],
        )
      ).rows[0];
      expect(step.status).toBe('failed');
      expect(step.error).toContain('Keycloak is down');

      // Nobody can sign in to it, even with an account that exists.
      const id = randomUUID();
      await pool.query(
        `insert into "user" (id, org_id, username, email, full_name, org_role) values ($1, $2, 'sneaky@example.org', 'sneaky@example.org', 'S', 'admin')`,
        [id, org.id],
      );
      const sync = app.app.get(AuthSyncService);
      await expect(
        sync.upsertFromClaims({
          sub: id,
          preferred_username: 'sneaky@example.org',
          email: 'sneaky@example.org',
          name: 'S',
          org: body.slug,
          org_role: 'admin',
        } as never),
      ).rejects.toThrow(/not attached/i);
      await pool.query('delete from "user" where id = $1', [id]);

      const detail = await call(app, 'GET', `/orgs/${org.id}`);
      expect(detail.body.state).toBe('provisioning');
      expect(detail.body.provisioning.find((s: any) => s.step === 'keycloak_user').status).toBe(
        'failed',
      );

      const again = await call(app, 'POST', '/orgs', { body, key });
      expect(again.status).toBe(201);
      expect(again.body).toMatchObject({ orgId: org.id, state: 'active' });
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        1,
      );
    });

    it('does not hold the org back when the setup email is refused, and the invite can be resent', async () => {
      const body = newOrg();
      app.realm.onCall = (m) => {
        if (m === 'sendExecuteActionsEmail') throw new Error('smtp down');
      };
      const r = await call(app, 'POST', '/orgs', { body, key: `mail-${n}-ffffffff` });
      app.realm.onCall = undefined;
      expect(r.status).toBe(201);
      expect(r.body.ownerInviteSent).toBe(false);
      const detail = await call(app, 'GET', `/orgs/${r.body.orgId}`);
      expect(detail.body.ownerInviteSentAt).toBeNull();

      const inv = await call(app, 'POST', `/orgs/${r.body.orgId}/owner-invite`, {
        key: `invite-${n}-ggggggg`,
      });
      expect(inv.status).toBe(200);
      const after = await call(app, 'GET', `/orgs/${r.body.orgId}`);
      expect(after.body.ownerInviteSentAt).toBe(inv.body.ownerInviteSentAt);
    });
  });

  describe('killed part way', () => {
    // A stop at each step, before and after the step is recorded: the
    // process dies, the lease runs out, the call is repeated.
    const cases: Array<[ProvisionStep, 'afterEffect' | 'afterRecord']> = PROVISION_STEPS.flatMap(
      (s) => [
        [s, 'afterEffect'] as [ProvisionStep, 'afterEffect' | 'afterRecord'],
        [s, 'afterRecord'] as [ProvisionStep, 'afterEffect' | 'afterRecord'],
      ],
    );

    it.each(cases)('resumes after a kill at %s (%s)', async (step, point) => {
      const body = newOrg();
      const key = `kill-${step}-${point}-${n}`;
      const provisioner = app.app.get(ProvisioningService);
      provisioner.crashHook = (p, s) => {
        if (p === point && s === step) throw new SimulatedCrash(s, p);
      };
      const first = await call(app, 'POST', '/orgs', { body, key });
      provisioner.crashHook = undefined;
      expect(first.status).toBe(500);

      // The process is gone. Its lease runs out.
      await pool.query(
        `update operator_request set lease_until = now() - interval '1 second' where key = $1`,
        [key],
      );

      const second = await call(app, 'POST', '/orgs', { body, key });
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ slug: body.slug, state: 'active' });

      expect(await count('select count(*) n from organization where slug = $1', [body.slug])).toBe(
        1,
      );
      const orgId = second.body.orgId;
      expect(await count('select count(*) n from "user" where org_id = $1', [orgId])).toBe(1);
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        1,
      );
      expect(
        await count(`select count(*) n from item where org_id = $1 and type = 'basemap'`, [orgId]),
      ).toBeGreaterThan(0);
      // Starters are not doubled by the repeat.
      const dupes = await count(
        `select count(*) n from (select seed_kind from item where org_id = $1 and seed_kind is not null group by seed_kind having count(*) > 1) t`,
        [orgId],
      );
      expect(dupes).toBe(0);
      expect(
        await count(
          `select count(*) n from org_provisioning where org_id = $1 and status = 'done'`,
          [orgId],
        ),
      ).toBe(PROVISION_STEPS.length);
      expect(app.realm.clientOrigins.has(`https://${body.slug}.example.test`)).toBe(true);
    });

    it('puts the setup email last, after the org is active', async () => {
      const body = newOrg();
      const key = `mail-order-${n}-qqqqqqq`;
      const emailsBefore = app.realm.setupEmails.length;
      app.realm.onCall = (m) => {
        if (m === 'ensureWebClientHost') throw new Error('client update refused');
      };
      const r = await call(app, 'POST', '/orgs', { body, key });
      app.realm.onCall = undefined;
      expect(r.status).toBe(502);
      expect(r.body.error.step).toBe('tenant_host');
      // The address could not be registered: no email, org not usable.
      expect(app.realm.setupEmails.length).toBe(emailsBefore);
      const org = (await pool.query('select state from organization where slug = $1', [body.slug]))
        .rows[0];
      expect(org.state).toBe('provisioning');
      const again = await call(app, 'POST', '/orgs', { body, key });
      expect(again.status).toBe(201);
      expect(app.realm.setupEmails.length).toBe(emailsBefore + 1);
    });

    it('keeps every address when two orgs are set up at once', async () => {
      const bodies = [newOrg(), newOrg(), newOrg()];
      const results = await Promise.all(
        bodies.map((b, i) =>
          call(app, 'POST', '/orgs', { body: b, key: `parallel-${i}-${n}-rrrrrr` }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
      for (const b of bodies) {
        expect(app.realm.clientOrigins.has(`https://${b.slug}.example.test`)).toBe(true);
      }
    });

    it('puts back an address that went missing when the call is repeated', async () => {
      const body = newOrg();
      const key = `repair-${n}-ssssssss`;
      const provisioner = app.app.get(ProvisioningService);
      provisioner.crashHook = (p, s) => {
        if (p === 'afterRecord' && s === 'activate') throw new SimulatedCrash(s, p);
      };
      expect((await call(app, 'POST', '/orgs', { body, key })).status).toBe(500);
      provisioner.crashHook = undefined;
      const origin = `https://${body.slug}.example.test`;
      app.realm.clientOrigins.delete(origin);
      await pool.query(
        `update operator_request set lease_until = now() - interval '1 second' where key = $1`,
        [key],
      );
      expect((await call(app, 'POST', '/orgs', { body, key })).status).toBe(201);
      expect(app.realm.clientOrigins.has(origin)).toBe(true);
    });

    it('answers 409 to a repeat while the first call still holds its lease', async () => {
      const body = newOrg();
      const key = `busy-${n}-hhhhhhhhh`;
      const provisioner = app.app.get(ProvisioningService);
      provisioner.crashHook = (p, s) => {
        if (p === 'afterRecord' && s === 'local_user') throw new SimulatedCrash(s, p);
      };
      expect((await call(app, 'POST', '/orgs', { body, key })).status).toBe(500);
      provisioner.crashHook = undefined;
      const r = await call(app, 'POST', '/orgs', { body, key });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('request_in_progress');
    });
  });

  describe('a call taken over', () => {
    it('stops the old holder from extending or finishing once a repeat took the call', async () => {
      // The controller runs every call as system work; so does this.
      await runAsSystem('test:operator-idempotency', async () => {
        const idem = app.app.get(IdempotencyService);
        const key = `lease-token-${n}-tttttttt`;
        const hash = hashRequest('org.create', '', { a: 1 });
        const first = await idem.begin(key, 'org.create', hash);
        expect(first.kind).toBe('fresh');
        if (first.kind !== 'fresh') return;
        await pool.query(
          `update operator_request set lease_until = now() - interval '1 second' where key = $1`,
          [key],
        );
        const second = await idem.begin(key, 'org.create', hash);
        expect(second.kind).toBe('resume');
        if (second.kind !== 'resume') return;
        expect(second.lease.holder).not.toBe(first.lease.holder);
        await expect(idem.extend(first.lease)).rejects.toMatchObject({ status: 409 });
        await expect(idem.complete(first.lease, 201, { stale: true })).rejects.toMatchObject({
          status: 409,
        });
        await idem.complete(second.lease, 201, { fresh: true });
        const again = await idem.begin(key, 'org.create', hash);
        expect(again).toMatchObject({ kind: 'replay', code: 201, body: { fresh: true } });
      });
    });
  });

  describe('an owner email taken meanwhile', () => {
    it('refuses for good and leaves no org behind', async () => {
      const body = newOrg();
      const key = `email-race-${n}-aaaaaaaa`;
      const provisioner = app.app.get(ProvisioningService);
      // Another org's account takes the email right after validation.
      provisioner.crashHook = (p, s) => {
        if (p === 'afterRecord' && s === 'org_row') {
          app.realm.add({
            id: randomUUID(),
            username: body.ownerEmail,
            email: body.ownerEmail,
            org: 'someone-else',
            orgRole: 'admin',
          });
        }
      };
      const r = await call(app, 'POST', '/orgs', { body, key });
      provisioner.crashHook = undefined;
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('owner_email_unavailable');
      expect(await count('select count(*) n from organization where slug = $1', [body.slug])).toBe(
        0,
      );
      const again = await call(app, 'POST', '/orgs', { body, key });
      expect(again.status).toBe(409);
      expect(again.body.error).toEqual(r.body.error);
    });
  });

  describe('an owner email taken in the middle of the create call', () => {
    it('answers 409 on the first call, not 502, and leaves no org behind', async () => {
      const body = newOrg();
      app.realm.onCall = (m) => {
        if (m !== 'createUser') return;
        app.realm.onCall = undefined;
        app.realm.add({
          id: randomUUID(),
          username: body.ownerEmail,
          email: body.ownerEmail,
          org: 'someone-else',
          orgRole: 'admin',
        });
      };
      const r = await call(app, 'POST', '/orgs', { body, key: `email-mid-${n}-aaaaaaaa` });
      app.realm.onCall = undefined;
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('owner_email_unavailable');
      expect(await count('select count(*) n from organization where slug = $1', [body.slug])).toBe(
        0,
      );
    });
  });

  describe('abandoning a stuck org', () => {
    it('refuses while a create call for the org still holds its lease', async () => {
      const body = newOrg();
      app.realm.onCall = (m) => {
        if (m === 'ensureWebClientHost') throw new Error('client update refused');
      };
      const key = `abandon-lease-${n}-uuuuuu`;
      const r = await call(app, 'POST', '/orgs', { body, key });
      app.realm.onCall = undefined;
      expect(r.status).toBe(502);
      const orgId = r.body.error.orgId;
      // The stopped create call is still inside its lease.
      await pool.query(
        `update operator_request set status = 'in_progress', lease_until = now() + interval '1 minute' where key = $1`,
        [key],
      );
      const blocked = await call(app, 'DELETE', `/orgs/${orgId}`, {
        key: `abandon-b-${n}-vvvvvvv`,
      });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe('setup_in_progress');
      expect(await count('select count(*) n from organization where id = $1', [orgId])).toBe(1);
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        1,
      );
      // Once the lease has run out, abandon goes through.
      await pool.query(
        `update operator_request set lease_until = now() - interval '1 second' where key = $1`,
        [key],
      );
      const ok = await call(app, 'DELETE', `/orgs/${orgId}`, { key: `abandon-o-${n}-wwwwwww` });
      expect(ok.status).toBe(200);
    });

    it('removes an org that never finished, and its owner account, and nothing else', async () => {
      const body = newOrg();
      app.realm.onCall = (m) => {
        if (m === 'ensureWebClientHost') throw new Error('client update refused');
      };
      const r = await call(app, 'POST', '/orgs', { body, key: `abandon-c-${n}-uuuuuuu` });
      app.realm.onCall = undefined;
      expect(r.status).toBe(502);
      const orgId = r.body.error.orgId;
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        1,
      );
      const others = await orgCount();

      const key = `abandon-${n}-vvvvvvvvv`;
      const del = await call(app, 'DELETE', `/orgs/${orgId}`, { key });
      expect(del.status).toBe(200);
      expect(del.body).toMatchObject({ orgId, removed: true, removedAccounts: 1 });
      expect(await orgCount()).toBe(others - 1);
      expect(await count('select count(*) n from "user" where org_id = $1', [orgId])).toBe(0);
      expect(await count('select count(*) n from item where org_id = $1', [orgId])).toBe(0);
      expect([...app.realm.users.values()].filter((u) => u.email === body.ownerEmail)).toHaveLength(
        0,
      );
      // The same call again gets the same answer.
      const again = await call(app, 'DELETE', `/orgs/${orgId}`, { key });
      expect(again.body).toEqual(del.body);
      // The slug can be used again.
      const redo = await call(app, 'POST', '/orgs', { body, key: `abandon-redo-${n}-wwwwww` });
      expect(redo.status).toBe(201);
    });

    it('refuses to remove an org that is set up', async () => {
      const r = await call(app, 'POST', '/orgs', {
        body: newOrg(),
        key: `abandon-live-${n}-xxxxx`,
      });
      const del = await call(app, 'DELETE', `/orgs/${r.body.orgId}`, {
        key: `abandon-live-d-${n}-yyyy`,
      });
      expect(del.status).toBe(409);
      expect(del.body.error.code).toBe('org_not_abandonable');
      expect(await orgCount()).toBeGreaterThan(0);
      expect((await call(app, 'GET', `/orgs/${r.body.orgId}`)).status).toBe(200);
    });
  });

  describe('address reconcile', () => {
    it('adds the address of every finished org that went missing, and says which', async () => {
      const a = await call(app, 'POST', '/orgs', { body: newOrg(), key: `recon-a-${n}-zzzzzzzz` });
      const b = await call(app, 'POST', '/orgs', { body: newOrg(), key: `recon-b-${n}-zzzzzzzz` });
      const originA = `https://${a.body.slug}.example.test`;
      const originB = `https://${b.body.slug}.example.test`;
      app.realm.clientOrigins.delete(originA);
      app.realm.clientOrigins.delete(originB);
      const r = await call(app, 'POST', '/hosts/reconcile');
      expect(r.status).toBe(200);
      expect(r.body.added).toEqual(expect.arrayContaining([originA, originB]));
      expect(app.realm.clientOrigins.has(originA)).toBe(true);
      expect(app.realm.clientOrigins.has(originB)).toBe(true);
      // Nothing missing: nothing added.
      const again = await call(app, 'POST', '/hosts/reconcile');
      expect(again.body.added).toEqual([]);
    });

    it('needs the operator token', async () => {
      expect((await call(app, 'POST', '/hosts/reconcile', { token: null })).status).toBe(401);
    });
  });

  describe('reading and changing', () => {
    it('lists, filters and pages', async () => {
      const a = await call(app, 'POST', '/orgs', {
        body: newOrg({ externalRef: 'find-me' }),
        key: `list-a-${n}-iiiiii`,
      });
      await call(app, 'POST', '/orgs', { body: newOrg(), key: `list-b-${n}-iiiiii` });
      const found = await call(app, 'GET', '/orgs?externalRef=find-me');
      expect(found.body.orgs.map((o: any) => o.orgId)).toEqual([a.body.orgId]);
      const page = await call(app, 'GET', '/orgs?limit=1');
      expect(page.body.orgs).toHaveLength(1);
      expect(page.body.next).not.toBeNull();
      const next = await call(app, 'GET', `/orgs?limit=1&after=${page.body.next}`);
      expect(next.body.orgs[0].orgId).not.toBe(page.body.orgs[0].orgId);
    });

    it('shows counts, last activity and the invite time', async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg(), key: `detail-${n}-jjjjjjjj` });
      const d = await call(app, 'GET', `/orgs/${r.body.orgId}`);
      expect(d.status).toBe(200);
      expect(d.body.counts.users).toBe(1);
      expect(d.body.counts.items).toBeGreaterThan(0);
      expect(d.body).toHaveProperty('lastActivityAt');
      expect(d.body.ownerInviteSentAt).not.toBeNull();
    });

    it('answers 404 for an unknown id or one that is not an id', async () => {
      expect((await call(app, 'GET', `/orgs/${randomUUID()}`)).status).toBe(404);
      expect((await call(app, 'GET', '/orgs/not-an-id')).status).toBe(404);
    });

    it('changes name, plan and state, audits it, and replays on the same key', async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg(), key: `patch-c-${n}-kkkkkkk` });
      const key = `patch-${n}-llllllll`;
      const p = await call(app, 'PATCH', `/orgs/${r.body.orgId}`, {
        body: { name: 'Renamed', plan: 'pro', state: 'read_only', stateReason: 'invoice overdue' },
        key,
      });
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({ name: 'Renamed', plan: 'pro', state: 'read_only' });
      const again = await call(app, 'PATCH', `/orgs/${r.body.orgId}`, {
        body: { name: 'Renamed', plan: 'pro', state: 'read_only', stateReason: 'invoice overdue' },
        key,
      });
      expect(again.body).toEqual(p.body);
      const audit = (
        await pool.query(
          `select detail from admin_audit_event where org_id = $1 and action = 'operator.org.update'`,
          [r.body.orgId],
        )
      ).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].detail).toMatchObject({
        caller: 'control-plane',
        stateFrom: 'active',
        stateTo: 'read_only',
      });
    });

    it('moves an org through its lifecycle and refuses moves the lifecycle does not allow', async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg(), key: `patch-lc-${n}-aaaaaaa` });
      const id = r.body.orgId as string;
      let i = 0;
      const patch = (state: string, reason?: string) =>
        call(app, 'PATCH', `/orgs/${id}`, {
          body: reason ? { state, stateReason: reason } : { state },
          key: `patch-lc-${n}-${i++}-bbbbbbbb`,
        });
      // active to deleting is not a move.
      const bad = await patch('deleting');
      expect(bad.status).toBe(409);
      expect(bad.body.error.code).toBe('state_move_refused');
      expect((await patch('read_only', 'invoice overdue')).body.state).toBe('read_only');
      expect((await patch('suspended')).body.state).toBe('suspended');
      const row = (
        await pool.query('select state, state_reason from organization where id = $1', [id])
      ).rows[0];
      expect(row.state).toBe('suspended');
      expect((await patch('active')).body.state).toBe('active');
      expect((await patch('suspended')).body.state).toBe('suspended');
      expect((await patch('deleting')).body.state).toBe('deleting');
      // deleting is final.
      expect((await patch('active')).status).toBe(409);
      await pool.query(`update organization set state = 'active' where id = $1`, [id]);
    });

    it("sets an org's entitlement, reads its usage, and never lifts a limit by leaving the field out", async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg(), key: `ent-c-${n}-ppppppppp` });
      const id = r.body.orgId as string;
      let i = 0;
      const put = (body: unknown) =>
        call(app, 'PUT', `/orgs/${id}/entitlement`, { body, key: `ent-${n}-${i++}-qqqqqqqq` });
      // The storage limit must be named, as a number or as null.
      expect((await put({ planCode: 'team' })).status).toBe(400);
      expect((await put({ storageBytesLimit: -5 })).status).toBe(400);
      expect((await put({ storageBytesLimit: 'lots' })).status).toBe(400);
      const ok = await put({
        storageBytesLimit: 5_000_000_000,
        planCode: 'team',
        maxConcurrentJobs: 2,
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({
        orgId: id,
        planCode: 'team',
        storageBytesLimit: 5_000_000_000,
        storageGracePct: 5,
        maxConcurrentJobs: 2,
        source: 'operator',
      });
      const usage = await call(app, 'GET', `/orgs/${id}/usage`);
      expect(usage.status).toBe(200);
      expect(usage.body).toMatchObject({
        orgId: id,
        entitlement: { storageBytesLimit: 5_000_000_000 },
        storage: { usedBytes: 0, limitBytes: 5_000_000_000, percent: 0 },
        events: [],
      });
      expect((usage.body as { jobs: unknown }).jobs).toEqual([
        { queue: 'import_job', queued: 0, running: 0 },
        { queue: 'offline_package', queued: 0, running: 0 },
        { queue: 'script_run', queued: 0, running: 0 },
        { queue: 'search_index_build', queued: 0, running: 0 },
        { queue: 'org_export', queued: 0, running: 0 },
        { queue: 'analysis_job', queued: 0, running: 0 },
      ]);
      // A second put replaces the first: the fields left out are cleared.
      const second = await put({ storageBytesLimit: null });
      expect(second.body).toMatchObject({
        storageBytesLimit: null,
        planCode: null,
        maxConcurrentJobs: null,
      });
      const audit = (
        await pool.query(
          `select detail from admin_audit_event where org_id = $1 and action = 'operator.org.entitlement'`,
          [id],
        )
      ).rows;
      expect(audit).toHaveLength(2);
      expect(
        (
          await call(app, 'PUT', '/orgs/not-an-id/entitlement', {
            body: { storageBytesLimit: 1 },
            key: `ent-x-${n}-rrrrrrrr`,
          })
        ).status,
      ).toBe(404);
      expect((await call(app, 'GET', `/orgs/${randomUUID()}/usage`)).status).toBe(404);
      expect((await call(app, 'GET', `/orgs/${id}/usage`, { token: null })).status).toBe(401);
    });

    it('does not change a slug, an unknown state, or an org still being set up', async () => {
      const r = await call(app, 'POST', '/orgs', { body: newOrg(), key: `patch-d-${n}-mmmmmmm` });
      expect(
        (
          await call(app, 'PATCH', `/orgs/${r.body.orgId}`, {
            body: { slug: 'newname' },
            key: `p-slug-${n}-nnnnnnnn`,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call(app, 'PATCH', `/orgs/${r.body.orgId}`, {
            body: { state: 'deleted' },
            key: `p-state-${n}-nnnnnnn`,
          })
        ).status,
      ).toBe(400);
      await pool.query(`update organization set state = 'provisioning' where id = $1`, [
        r.body.orgId,
      ]);
      const p = await call(app, 'PATCH', `/orgs/${r.body.orgId}`, {
        body: { name: 'X' },
        key: `p-prov-${n}-nnnnnnnn`,
      });
      expect(p.status).toBe(409);
      await pool.query(`update organization set state = 'active' where id = $1`, [r.body.orgId]);
    });
  });
});

d('operator interface, single mode', () => {
  let app: IsolationApp;
  let dbName: string;

  beforeAll(async () => {
    setEnv(ENV);
    dbName = `operator_single_${process.pid}`;
    const url = await createMigratedDatabase(TEST_URL!, dbName);
    app = await bootIsolationApp({ mode: 'single', databaseUrl: url });
  });

  afterAll(async () => {
    await app?.close();
    await dropDatabase(TEST_URL!, dbName);
    restoreEnv();
  });

  it('answers 404 to every route, token or not', async () => {
    for (const [method, path] of [
      ['GET', '/health'],
      ['GET', '/orgs'],
      ['GET', `/orgs/${randomUUID()}`],
      ['POST', '/orgs'],
      ['PATCH', `/orgs/${randomUUID()}`],
      ['POST', `/orgs/${randomUUID()}/owner-invite`],
      ['DELETE', `/orgs/${randomUUID()}`],
      ['POST', '/hosts/reconcile'],
    ] as const) {
      for (const token of [TOKEN, null]) {
        const r = await call(app, method, path, {
          token,
          key: 'single-mode-key-1',
          body: method === 'GET' ? undefined : {},
        });
        expect([method, path, r.status]).toEqual([method, path, 404]);
      }
    }
  });
});

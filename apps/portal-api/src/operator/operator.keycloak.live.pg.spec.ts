// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Org setup against a REAL Keycloak, with the API's own service
// account (the one in infra/keycloak/realm-gratis-gis.prod.json.tmpl).
// Skips unless OPERATOR_LIVE_KEYCLOAK_URL and TEST_DATABASE_URL are
// set. Start Keycloak 26 with the realm imported, run
// infra/keycloak/patch-user-profile-via-docker.py against it (KC_URL,
// KC_ADMIN_PASS), then:
//
//   OPERATOR_LIVE_KEYCLOAK_URL=http://localhost:8180 \
//   OPERATOR_LIVE_ADMIN_SECRET=<portal-api-admin secret> \
//   OPERATOR_LIVE_PROVISIONER_SECRET=<portal-provisioner secret> \
//   OPERATOR_LIVE_ADMIN_PASS=<master admin password, for read-back> \
//   TEST_DATABASE_URL=... pnpm --filter @gratis-gis/portal-api test operator.keycloak.live
//
// What it shows depends on the service account's roles: without
// narrow provisioning account the address step finishes; without it
// (only the API's own account) the step stops and is named.

import { createHash, randomUUID } from 'node:crypto';

import { Pool } from 'pg';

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

const TEST_URL = process.env.TEST_DATABASE_URL;
const LIVE = process.env.OPERATOR_LIVE_KEYCLOAK_URL;
const d = TEST_URL && LIVE ? describe : describe.skip;

jest.setTimeout(240_000);

const TOKEN = 'live-test-token-0123456789abcdef0123456789abcdef';
const saved = new Map<string, string | undefined>();
function setEnv(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
}

d('org setup against a real Keycloak', () => {
  let app: IsolationApp;
  let pool: Pool;
  let dbName: string;
  let lock: LockLogins | undefined;

  beforeAll(async () => {
    setEnv({
      ISOLATION_REAL_KEYCLOAK: '1',
      KEYCLOAK_INTERNAL_URL: LIVE!,
      KEYCLOAK_ADMIN_CLIENT_ID: 'portal-api-admin',
      KEYCLOAK_ADMIN_CLIENT_SECRET: process.env.OPERATOR_LIVE_ADMIN_SECRET ?? 'admin-client-secret',
      ...(process.env.OPERATOR_LIVE_PROVISIONER_SECRET
        ? {
            KEYCLOAK_PROVISIONER_CLIENT_ID: 'portal-provisioner',
            KEYCLOAK_PROVISIONER_CLIENT_SECRET: process.env.OPERATOR_LIVE_PROVISIONER_SECRET,
          }
        : {}),
      OPERATOR_API_TOKEN_SHA256: createHash('sha256').update(TOKEN).digest('hex'),
      CLOUD_BASE_DOMAIN: 'live.example.test',
      OPERATOR_CONFIRM_HOST: '0',
    });
    dbName = `operator_live_${process.pid}`;
    const url = await createMigratedDatabase(TEST_URL!, dbName);
    pool = new Pool({ connectionString: url, max: 2 });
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
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function call(method: string, path: string, key: string, body?: unknown) {
    const res = await testFetch(`${app.baseUrl}/api/operator/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'idempotency-key': key,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  const PROVISIONER = process.env.OPERATOR_LIVE_PROVISIONER_SECRET;
  const kcUrl = LIVE!;
  const realmPath = '/admin/realms/gratis-gis';

  async function token(realm: string, form: Record<string, string>): Promise<string> {
    const res = await fetch(`${kcUrl}/realms/${realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
    });
    return ((await res.json()) as { access_token: string }).access_token;
  }
  const masterToken = () =>
    token('master', {
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: process.env.OPERATOR_LIVE_ADMIN_PASS ?? 'admin',
    });

  async function webClient(tok: string) {
    const list = await fetch(`${kcUrl}${realmPath}/clients?clientId=portal-web`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    const id = ((await list.json()) as Array<{ id: string }>)[0]!.id;
    const get = await fetch(`${kcUrl}${realmPath}/clients/${id}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    return { id, rep: (await get.json()) as { redirectUris: string[]; webOrigins: string[] } };
  }

  const itWith = PROVISIONER ? it : it.skip;
  const itWithout = PROVISIONER ? it.skip : it;

  itWith(
    'finishes setup of two orgs with the narrow account, keeping the other addresses',
    async () => {
      const admin = await masterToken();
      const before = (await webClient(admin)).rep;
      const kc = app.app.get(
        (await import('../admin/keycloak-admin.service.js')).KeycloakAdminService,
      );
      const slugs: string[] = [];
      for (const n of [1, 2]) {
        const slug = `live-${randomUUID().slice(0, 6)}`;
        slugs.push(slug);
        const email = `owner-${randomUUID().slice(0, 6)}@example.org`;
        const r = await call('POST', '/orgs', `live-create-${slug}-aaaa`, {
          slug,
          name: `Live Org ${n}`,
          ownerEmail: email,
          ownerName: 'Olivia Owner',
        });
        expect(r.status).toBe(201);
        expect(r.body.state).toBe('active');
        const accounts = await kc.findAccountsByUsernameOrEmail(email, email);
        expect(accounts).toHaveLength(1);
        expect(accounts[0]!.attributes?.org).toEqual([slug]);
        expect(accounts[0]!.attributes?.org_role).toEqual(['admin']);
        expect(accounts[0]!.requiredActions).toEqual(
          expect.arrayContaining(['UPDATE_PASSWORD', 'VERIFY_EMAIL']),
        );
      }
      const after = (await webClient(admin)).rep;
      // Everything that was listed is still there, and both addresses were added.
      expect(after.redirectUris).toEqual(expect.arrayContaining(before.redirectUris));
      expect(after.webOrigins).toEqual(expect.arrayContaining(before.webOrigins));
      for (const slug of slugs) {
        expect(after.redirectUris.some((u) => u.includes(`${slug}.live.example.test`))).toBe(true);
        expect(after.webOrigins.some((u) => u.includes(`${slug}.live.example.test`))).toBe(true);
      }
      expect(
        await kc.webClientMissingHosts(slugs.map((s) => `https://${s}.live.example.test`)),
      ).toEqual([]);
    },
  );

  itWith('the narrow account can edit the web client and nothing else', async () => {
    const tok = await token('gratis-gis', {
      grant_type: 'client_credentials',
      client_id: 'portal-provisioner',
      client_secret: PROVISIONER!,
    });
    const h = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
    const admin = await masterToken();
    const ah = { authorization: `Bearer ${admin}` };
    const status = async (method: string, path: string, body?: unknown) =>
      (
        await fetch(`${kcUrl}${realmPath}${path}`, {
          method,
          headers: h,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      ).status;
    const adminClient = (
      (await (
        await fetch(`${kcUrl}${realmPath}/clients?clientId=portal-api-admin`, { headers: ah })
      ).json()) as Array<{ id: string }>
    )[0]!.id;
    const web = await webClient(tok);

    // What it is for.
    expect(await status('PUT', `/clients/${web.id}`, web.rep)).toBe(204);
    // What it must not do.
    expect(await status('DELETE', `/clients/${web.id}`)).toBe(403);
    expect(await status('GET', `/clients/${adminClient}`)).toBe(403);
    expect(await status('PUT', `/clients/${adminClient}`, { clientId: 'portal-api-admin' })).toBe(
      403,
    );
    expect(await status('POST', `/clients`, { clientId: 'extra-client' })).toBe(403);
    expect(await status('GET', `/users`)).toBe(403);
    expect(await status('POST', `/users`, { username: 'nope@example.org', enabled: true })).toBe(
      403,
    );
    expect(await status('GET', `/identity-provider/instances`)).toBe(403);
    expect(await status('GET', `/clients/${adminClient}/service-account-user`)).toBe(403);
    expect(
      await status('PUT', `/clients/${web.id}/management/permissions`, { enabled: false }),
    ).toBe(403);
    // The lookup shows it the web client only.
    const seen = (await (
      await fetch(`${kcUrl}${realmPath}/clients`, { headers: h })
    ).json()) as Array<{ clientId: string }>;
    expect(seen.map((c) => c.clientId)).toEqual(['portal-web']);
  });

  itWithout('stops at the address step with only the API account', async () => {
    const slug = `live-${randomUUID().slice(0, 6)}`;
    const email = `owner-${randomUUID().slice(0, 6)}@example.org`;
    const r = await call('POST', '/orgs', `live-create-${slug}-aaaa`, {
      slug,
      name: 'Live Org',
      ownerEmail: email,
      ownerName: 'Olivia Owner',
    });
    const kc = app.app.get(
      (await import('../admin/keycloak-admin.service.js')).KeycloakAdminService,
    );
    expect(r.status).toBe(502);
    expect(r.body.error.step).toBe('tenant_host');
    const org = (
      await pool.query('select state, owner_invite_sent_at from organization where slug = $1', [
        slug,
      ])
    ).rows[0];
    expect(org.state).toBe('provisioning');
    expect(org.owner_invite_sent_at).toBeNull();
    const del = await call('DELETE', `/orgs/${r.body.error.orgId}`, `live-abandon-${slug}-bbb`);
    expect(del.status).toBe(200);
    expect(await kc.findAccountsByUsernameOrEmail(email, email)).toHaveLength(0);
  });
});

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
//   TEST_DATABASE_URL=... pnpm --filter @gratis-gis/portal-api test operator.keycloak.live
//
// What it shows depends on the service account's roles: without
// manage-clients the address step stops with the step named; with it,
// setup finishes.

import { createHash, randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import {
  bootIsolationApp,
  createMigratedDatabase,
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

  beforeAll(async () => {
    setEnv({
      ISOLATION_REAL_KEYCLOAK: '1',
      KEYCLOAK_INTERNAL_URL: LIVE!,
      KEYCLOAK_ADMIN_CLIENT_ID: 'portal-api-admin',
      KEYCLOAK_ADMIN_CLIENT_SECRET: process.env.OPERATOR_LIVE_ADMIN_SECRET ?? 'admin-client-secret',
      OPERATOR_API_TOKEN_SHA256: createHash('sha256').update(TOKEN).digest('hex'),
      CLOUD_BASE_DOMAIN: 'live.example.test',
      OPERATOR_CONFIRM_HOST: '0',
    });
    dbName = `operator_live_${process.pid}`;
    const url = await createMigratedDatabase(TEST_URL!, dbName);
    pool = new Pool({ connectionString: url, max: 2 });
    app = await bootIsolationApp({ mode: 'multi', databaseUrl: url });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await dropDatabase(TEST_URL!, dbName);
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

  it('makes the account with its org attribute, and stops or finishes at the address step', async () => {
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
    const accounts = await kc.findAccountsByUsernameOrEmail(email, email);
    // The account exists once, with the org attribute kept by the realm.
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.attributes?.org).toEqual([slug]);
    expect(accounts[0]!.attributes?.org_role).toEqual(['admin']);
    expect(accounts[0]!.requiredActions).toEqual(
      expect.arrayContaining(['UPDATE_PASSWORD', 'VERIFY_EMAIL']),
    );

    if (r.status === 201) {
      expect(r.body.state).toBe('active');
      return;
    }
    // Without manage-clients: stops at the address step, org unusable, no email.
    expect(r.status).toBe(502);
    expect(r.body.error.step).toBe('tenant_host');
    const org = (
      await pool.query('select state, owner_invite_sent_at from organization where slug = $1', [
        slug,
      ])
    ).rows[0];
    expect(org.state).toBe('provisioning');
    expect(org.owner_invite_sent_at).toBeNull();
    const step = (await pool.query(`select error from org_provisioning where step = 'tenant_host'`))
      .rows[0];
    expect(step.error).toMatch(/403/);

    // Abandoning removes the org and the account.
    const del = await call('DELETE', `/orgs/${r.body.error.orgId}`, `live-abandon-${slug}-bbb`);
    expect(del.status).toBe(200);
    expect(del.body.removedAccounts).toBe(1);
    expect(await kc.findAccountsByUsernameOrEmail(email, email)).toHaveLength(0);
  });
});

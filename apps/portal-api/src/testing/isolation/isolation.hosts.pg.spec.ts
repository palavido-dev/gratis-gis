// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two organizations on one install that routes by address
// (GRATIS_TENANCY=multi with a base domain). Two runs:
//
// 1. The whole isolation suite again, with every request sent to the
//    address of the org the caller belongs to (the harness adds
//    `X-Forwarded-Host: iso-a.cloud.test` and so on, as the proxy does).
//    Nothing about what each route must refuse changes.
// 2. The address rules themselves: an org's credential refused at
//    another org's address, on every route; names that belong to no
//    org; links that stay on the org's own address.
//
// See docs/testing/org-isolation.md.

import {
  buildRequest,
  expectVerdict,
  probeOrder,
  runCheck,
  startSuite,
  stopSuite,
  SUITE_BASE_DOMAIN,
  type SuiteState,
} from './suite.js';
import { HostOrgResolver, isHostExemptPath } from '../../common/host-context.middleware.js';
import { randomUUID } from 'node:crypto';
import { api, hostOf, tokenFor } from './seed.js';
import { signTestToken } from './harness.js';
import { hashInviteToken } from '../../org-invite/org-invite.service.js';
import { topicsFor } from './topics.js';

const TEST_URL = process.env.TEST_DATABASE_URL;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the isolation suite would silently skip.',
  );
}

const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(300_000);

d(
  `org isolation over HTTP, routed by address${TEST_URL ? '' : ' (skipped: TEST_DATABASE_URL is unset)'}`,
  () => {
    let state: SuiteState;

    beforeAll(async () => {
      state = await startSuite('multi', TEST_URL!, { hosts: true });
    });

    afterAll(async () => {
      await stopSuite(state, TEST_URL!, 'multi', { hosts: true });
    });

    describe('the isolation suite, every request at the caller org address', () => {
      it.each(topicsFor('multi'))('%s', async (name, topic) => {
        expectVerdict('multi', `topic: ${name}`, await topic.run(state));
      });

      it.each(probeOrder())('%s', async (key, entry) => {
        expectVerdict('multi', key, await runCheck(state, key, entry));
      });
    });

    describe('a credential of one org at the address of another', () => {
      const hostA = (): Record<string, string> => ({ 'x-forwarded-host': hostOf(state.fx.A.slug) });

      it('is refused on every route, for a signed-in user of the other org', async () => {
        const failures: string[] = [];
        for (const [key, entry] of probeOrder()) {
          const req = buildRequest(key, entry, state.fx.A, state.fx.B);
          // Probes and the control plane belong to no org (no address check).
          if (isHostExemptPath(req.path.split('?')[0] ?? '')) continue;
          const r = await api(
            state.app.baseUrl,
            state.fx.B.users.admin,
            req.method,
            req.path,
            req.body,
            hostA(),
          );
          if (r.status !== 401) {
            failures.push(`${key}: ${r.status} ${r.text.slice(0, 100)}`);
          }
          if (r.text.includes(state.fx.A.secrets[0] ?? '\u0000')) {
            failures.push(`${key}: the answer holds a secret of org A`);
          }
        }
        expect(failures).toEqual([]);
      });

      it('is refused for a personal API key of the other org', async () => {
        const key = state.fx.B.apiKeyToken;
        expect(key).toBeTruthy();
        const r = await api(
          state.app.baseUrl,
          { token: key! },
          'GET',
          '/api/items',
          undefined,
          hostA(),
        );
        expect(r.status).toBe(401);
      });

      it('answers with the address of the org the credential belongs to', async () => {
        const r = await api(
          state.app.baseUrl,
          state.fx.B.users.admin,
          'GET',
          '/api/items',
          undefined,
          hostA(),
        );
        const body = r.body as { hostOrg?: string; signedInOrg?: string; signedInOrgUrl?: string };
        expect(body.hostOrg).toBe(state.fx.A.slug);
        expect(body.signedInOrg).toBe(state.fx.B.slug);
        expect(body.signedInOrgUrl).toBe(`https://${hostOf(state.fx.B.slug)}`);
      });

      it('still works at the credential own address', async () => {
        const r = await api(state.app.baseUrl, state.fx.B.users.admin, 'GET', '/api/items');
        expect(r.status).toBe(200);
      });
    });

    describe('accepting an invitation', () => {
      const EMAIL = 'newcomer@invite.test';
      const TOKEN = 'invite-token-for-the-isolation-suite-0001';
      const login = (over: Record<string, unknown> = {}): { token: string } => ({
        token: signTestToken({
          sub: 'newcomer-sub',
          preferred_username: EMAIL,
          email: EMAIL,
          email_verified: true,
          name: 'New Comer',
          ...over,
        } as Parameters<typeof signTestToken>[0]),
      });
      const accept = (u: { token: string }, host: string, token = TOKEN) =>
        api(state.app.baseUrl, u, 'POST', '/api/org-invites/accept', { token }, { 'x-forwarded-host': hostOf(host) });

      beforeAll(async () => {
        await state.pool.query(
          `INSERT INTO org_invite (org_id, email, org_role, token_hash, expires_at)
           VALUES ($1, $2, 'contributor', $3, now() + interval '1 day')`,
          [state.fx.A.orgId, EMAIL, hashInviteToken(TOKEN)],
        );
      });

      it('lists only the pending invitations of the caller org', async () => {
        const r = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', '/api/admin/org-invites', undefined, {
          'x-forwarded-host': hostOf(state.fx.A.slug),
        });
        expect(r.status).toBe(200);
        expect(r.text).toContain(`invitee-${state.fx.A.slug}@example.test`);
        expect(r.text).not.toContain(`invitee-${state.fx.B.slug}@example.test`);
      });

      it('is refused at an address that is not the invited org, and for another e-mail', async () => {
        expect((await accept(login(), state.fx.B.slug)).status).toBe(400);
        expect((await accept(login({ email: 'other@invite.test' }), state.fx.A.slug)).status).toBe(400);
        expect((await accept(login({ email_verified: false }), state.fx.A.slug)).status).toBe(400);
        expect((await accept({ token: '' }, state.fx.A.slug)).status).toBe(401);
      });

      it('makes the member row, and the login then works at that address only', async () => {
        const u = login();
        expect((await api(state.app.baseUrl, u, 'GET', '/api/items', undefined, { 'x-forwarded-host': hostOf(state.fx.A.slug) })).status).toBe(401);
        const r = await accept(u, state.fx.A.slug);
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ orgSlug: state.fx.A.slug });
        expect((await api(state.app.baseUrl, u, 'GET', '/api/items', undefined, { 'x-forwarded-host': hostOf(state.fx.A.slug) })).status).toBe(200);
        expect((await api(state.app.baseUrl, u, 'GET', '/api/items', undefined, { 'x-forwarded-host': hostOf(state.fx.B.slug) })).status).toBe(401);
        expect((await accept(u, state.fx.A.slug)).status).toBe(200);
      });
    });

    describe('custom domains', () => {
      const at = (key: 'A' | 'B') => ({ 'x-forwarded-host': hostOf(state.fx[key].slug) });
      const customHost = (key: 'A' | 'B') => `maps-${state.fx[key].slug}.example.org`;
      const rowId = async (key: 'A' | 'B') =>
        (await state.pool.query('SELECT id FROM org_custom_domain WHERE org_id = $1', [state.fx[key].orgId])).rows[0]
          .id as string;

      it('lists only the admin\'s own org domains', async () => {
        const r = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', '/api/admin/custom-domains', undefined, at('A'));
        expect(r.status).toBe(200);
        expect(r.text).toContain(customHost('A'));
        expect(r.text).not.toContain(customHost('B'));
      });

      it('cannot check or delete another org\'s domain, and that row survives', async () => {
        const id = await rowId('B');
        const admin = state.fx.A.users.admin;
        expect((await api(state.app.baseUrl, admin, 'POST', `/api/admin/custom-domains/${id}/check`, {}, at('A'))).status).toBe(404);
        expect((await api(state.app.baseUrl, admin, 'DELETE', `/api/admin/custom-domains/${id}`, undefined, at('A'))).status).toBe(404);
        const left = await state.pool.query('SELECT 1 FROM org_custom_domain WHERE id = $1', [id]);
        expect(left.rowCount).toBe(1);
      });

      it('refuses every identity-provider credential at a custom address, even on a public route', async () => {
        for (const path of ['/api/items', '/api/public/landing']) {
          const r = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', path, undefined, {
            'x-forwarded-host': customHost('A'),
          });
          expect(r.status).toBe(401);
          expect(r.text).toContain('custom_host_credential_refused');
        }
      });
    });

    describe('signing in at a custom address', () => {
      const slugHost = (key: 'A' | 'B') => ({ 'x-forwarded-host': hostOf(state.fx[key].slug) });
      const customHost = (key: 'A' | 'B') => `maps-${state.fx[key].slug}.example.org`;
      const atCustom = (key: 'A' | 'B', extra: Record<string, string> = {}) => ({
        'x-forwarded-host': customHost(key),
        ...extra,
      });
      const cookieOf = (r: { headers: Headers }, name: string): string | undefined => {
        for (const c of r.headers.getSetCookie()) {
          const [pair] = c.split(';');
          if (pair?.startsWith(`${name}=`) && pair.length > name.length + 1) return pair.slice(name.length + 1);
        }
        return undefined;
      };
      const STATE_COOKIE = '__Host-gg_cs_state';
      const SESSION_COOKIE = '__Host-gg_cs';

      /** start at the custom host, agree at the org address, return the finish path and the state. */
      async function handoff(
        user: { token: string },
        pageOf: 'A' | 'B',
        hostOfCode: 'A' | 'B' = pageOf,
      ) {
        const start = await api(state.app.baseUrl, null, 'GET', '/api/custom-signin/start', undefined, atCustom(pageOf));
        expect(start.status).toBe(302);
        const stateValue = cookieOf(start, STATE_COOKIE)!;
        expect(stateValue).toBeTruthy();
        expect(start.headers.get('location')).toContain(`state=${stateValue}`);
        const consent = await api(
          state.app.baseUrl,
          user,
          'POST',
          '/api/custom-signin/consent',
          { host: customHost(hostOfCode), state: stateValue },
          slugHost(pageOf),
        );
        return { stateValue, consent };
      }
      async function finish(redirect: string, stateCookie: string, at: 'A' | 'B') {
        const u = new URL(redirect);
        return await api(
          state.app.baseUrl,
          null,
          'GET',
          `${u.pathname}${u.search}`,
          undefined,
          atCustom(at, { cookie: `${STATE_COOKIE}=${stateCookie}` }),
        );
      }
      const sessionRequest = (key: 'A' | 'B', session: string, path = '/api/items') =>
        api(state.app.baseUrl, null, 'GET', path, undefined, atCustom(key, { cookie: `${SESSION_COOKIE}=${session}` }));

      it('opens a session for a member, only after consent, and the code works once', async () => {
        const { stateValue, consent } = await handoff(state.fx.A.users.admin, 'A');
        expect(consent.status).toBe(200);
        const redirect = (consent.body as { redirect: string }).redirect;
        expect(new URL(redirect).host).toBe(customHost('A'));
        const ok = await finish(redirect, stateValue, 'A');
        expect(ok.status).toBe(302);
        expect(ok.headers.get('location')).toBe('/');
        expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
        expect(ok.headers.get('cache-control')).toContain('no-store');
        const session = cookieOf(ok, SESSION_COOKIE)!;
        expect(session).toBeTruthy();
        expect((await sessionRequest('A', session)).status).toBe(200);
        // The same code again opens nothing.
        const again = await finish(redirect, stateValue, 'A');
        expect(again.status).toBe(302);
        expect(cookieOf(again, SESSION_COOKIE)).toBeUndefined();
      });

      it('refuses a code without its own state cookie, and with another state', async () => {
        const { stateValue, consent } = await handoff(state.fx.A.users.admin, 'A');
        const redirect = (consent.body as { redirect: string }).redirect;
        const wrong = await finish(redirect, 'x'.repeat(43), 'A');
        expect(cookieOf(wrong, SESSION_COOKIE)).toBeUndefined();
        const none = await api(
          state.app.baseUrl, null, 'GET', `${new URL(redirect).pathname}${new URL(redirect).search}`, undefined, atCustom('A'),
        );
        expect(cookieOf(none, SESSION_COOKIE)).toBeUndefined();
        // The right state still works afterwards: a failed try burned nothing.
        expect(cookieOf(await finish(redirect, stateValue, 'A'), SESSION_COOKIE)).toBeTruthy();
      });

      it('gives no code to a person of another org, and none for a host that is not this org\'s', async () => {
        const before = Number((await state.pool.query('SELECT count(*) FROM custom_login_code')).rows[0].count);
        // B's person at A's org address: refused as at any A route.
        const b = await handoff(state.fx.B.users.admin, 'A');
        expect(b.consent.status).toBe(401);
        // A's person naming B's custom host at A's address: the same plain refusal as an unknown name.
        const other = await handoff(state.fx.A.users.admin, 'A', 'B');
        expect(other.consent.status).toBe(403);
        const unknown = await api(state.app.baseUrl, state.fx.A.users.admin, 'POST', '/api/custom-signin/consent',
          { host: 'nobody.example.org', state: other.stateValue }, slugHost('A'));
        expect(unknown.status).toBe(403);
        const plain = (t: string) => t.replace(/"requestId":"[^"]*"/, '');
        expect(plain(unknown.text)).toBe(plain(other.consent.text));
        // A name the org has only claimed (pending) gives no code either.
        await state.pool.query(
          `INSERT INTO org_custom_domain (org_id, hostname, state, verify_token) VALUES ($1, $2, 'pending', $3)`,
          [state.fx.A.orgId, `pending-${state.fx.A.slug}.example.org`, `tok-${randomUUID()}`],
        );
        const pending = await api(state.app.baseUrl, state.fx.A.users.admin, 'POST', '/api/custom-signin/consent',
          { host: `pending-${state.fx.A.slug}.example.org`, state: other.stateValue }, slugHost('A'));
        expect(pending.status).toBe(403);
        const after = Number((await state.pool.query('SELECT count(*) FROM custom_login_code')).rows[0].count);
        expect(after).toBe(before);
      });

      it('refuses a code for one org\'s custom host at another org\'s custom host', async () => {
        const { stateValue, consent } = await handoff(state.fx.A.users.admin, 'A');
        const redirect = (consent.body as { redirect: string }).redirect;
        const atB = await finish(redirect, stateValue, 'B');
        expect(cookieOf(atB, SESSION_COOKIE)).toBeUndefined();
      });

      it('refuses a session of A\'s custom host at B\'s custom host and at either org address', async () => {
        const { stateValue, consent } = await handoff(state.fx.A.users.admin, 'A');
        const ok = await finish((consent.body as { redirect: string }).redirect, stateValue, 'A');
        const session = cookieOf(ok, SESSION_COOKIE)!;
        expect((await sessionRequest('B', session)).status).toBe(401);
        for (const key of ['A', 'B'] as const) {
          const r = await api(state.app.baseUrl, null, 'GET', '/api/items', undefined, {
            ...slugHost(key),
            cookie: `${SESSION_COOKIE}=${session}`,
          });
          expect(r.status).toBe(401);
        }
      });

      it('ends the session when the member row is turned off', async () => {
        const member = state.fx.A.users.admin;
        const { stateValue, consent } = await handoff(member, 'A');
        const ok = await finish((consent.body as { redirect: string }).redirect, stateValue, 'A');
        const session = cookieOf(ok, SESSION_COOKIE)!;
        expect((await sessionRequest('A', session)).status).toBe(200);
        await state.pool.query('UPDATE "user" SET disabled_at = now() WHERE id = $1', [member.id]);
        try {
          expect((await sessionRequest('A', session)).status).toBe(401);
        } finally {
          await state.pool.query('UPDATE "user" SET disabled_at = NULL WHERE id = $1', [member.id]);
        }
      });

      it('ends the session when the domain is no longer verified', async () => {
        const member = state.fx.A.users.admin;
        const { stateValue, consent } = await handoff(member, 'A');
        const ok = await finish((consent.body as { redirect: string }).redirect, stateValue, 'A');
        const session = cookieOf(ok, SESSION_COOKIE)!;
        expect(session).toBeTruthy();
        expect((await sessionRequest('A', session)).status).toBe(200);
        await state.pool.query(`UPDATE org_custom_domain SET state = 'failed' WHERE org_id = $1 AND hostname = $2`, [state.fx.A.orgId, customHost('A')]);
        try {
          // The session row is still there, but it no longer opens anything.
          expect((await state.pool.query('SELECT 1 FROM custom_session WHERE org_id = $1', [state.fx.A.orgId])).rowCount).toBeGreaterThan(0);
          expect((await sessionRequest('A', session)).status).toBe(401);
        } finally {
          await state.pool.query(`UPDATE org_custom_domain SET state = 'active' WHERE org_id = $1 AND hostname = $2`, [state.fx.A.orgId, customHost('A')]);
        }
      });

      it('refuses a sign-out or write that does not come from a page of that host', async () => {
        const { stateValue, consent } = await handoff(state.fx.A.users.admin, 'A');
        const ok = await finish((consent.body as { redirect: string }).redirect, stateValue, 'A');
        const session = cookieOf(ok, SESSION_COOKIE)!;
        const cookie = `${SESSION_COOKIE}=${session}`;
        const noOrigin = await api(state.app.baseUrl, null, 'POST', '/api/custom-signin/logout', undefined, atCustom('A', { cookie }));
        expect(noOrigin.status).toBe(401);
        const evil = await api(state.app.baseUrl, null, 'POST', '/api/custom-signin/logout', undefined,
          atCustom('A', { cookie, origin: 'https://evil.example' }));
        expect(evil.status).toBe(401);
        expect((await sessionRequest('A', session)).status).toBe(200);
        const good = await api(state.app.baseUrl, null, 'POST', '/api/custom-signin/logout', undefined,
          atCustom('A', { cookie, origin: `https://${customHost('A')}` }));
        expect(good.status).toBe(204);
        expect((await sessionRequest('A', session)).status).toBe(401);
      });

      it('is not offered on an org address, and start is not offered anywhere but a custom host', async () => {
        expect((await api(state.app.baseUrl, null, 'GET', '/api/custom-signin/start', undefined, slugHost('A'))).status).toBe(404);
        expect((await api(state.app.baseUrl, null, 'GET', '/api/custom-signin/finish?code=a&state=b', undefined, slugHost('A'))).status).toBe(404);
      });
    });

    describe('the users page, on member rows', () => {
      const at = (key: 'A' | 'B') => ({ 'x-forwarded-host': hostOf(state.fx[key].slug) });

      it('lists the members of the address org only, and reads no one of another org', async () => {
        const list = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', '/api/admin/users', undefined, at('A'));
        expect(list.status).toBe(200);
        const ids = (list.body as Array<{ id: string }>).map((u) => u.id);
        expect(ids).toEqual(expect.arrayContaining([state.fx.A.users.viewer.id, state.fx.A.users.admin.id]));
        expect(ids).not.toContain(state.fx.B.users.viewer.id);
        const other = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', `/api/admin/users/${state.fx.B.users.viewer.id}`, undefined, at('A'));
        expect(other.status).toBe(404);
      });

      it('changes a role on this org row, refuses login fields, and cannot reach another org', async () => {
        const id = state.fx.A.users.viewer.id;
        const admin = state.fx.A.users.admin;
        const ok = await api(state.app.baseUrl, admin, 'PATCH', `/api/admin/users/${id}`, { orgRole: 'contributor' }, at('A'));
        expect(ok.status).toBe(200);
        const back = await api(state.app.baseUrl, admin, 'PATCH', `/api/admin/users/${id}`, { orgRole: 'viewer' }, at('A'));
        expect(back.status).toBe(200);
        const login = await api(state.app.baseUrl, admin, 'PATCH', `/api/admin/users/${id}`, { email: 'x@example.test' }, at('A'));
        expect(login.status).toBe(400);
        const foreign = await api(state.app.baseUrl, admin, 'PATCH', `/api/admin/users/${state.fx.B.users.viewer.id}`, { orgRole: 'admin' }, at('A'));
        expect(foreign.status).toBe(404);
        const reset = await api(state.app.baseUrl, admin, 'POST', `/api/admin/users/${id}/reset-password`, {}, at('A'));
        expect(reset.status).toBe(403);
      });
    });

    describe('which organizations a login belongs to', () => {
      const ask = (who: { token: string } | null, host: string) =>
        api(state.app.baseUrl, who, 'GET', '/api/org-memberships', undefined, { 'x-forwarded-host': hostOf(host) });
      const slugs = (r: { body: unknown }) =>
        ((r.body as { organizations: Array<{ slug: string }> }).organizations ?? []).map((o) => o.slug).sort();

      beforeAll(async () => {
        // A member row learns its login on the first request at its
        // address; the list reads by that login.
        for (const [who, org] of [[state.fx.A.users.viewer, state.fx.A], [state.fx.B.users.admin, state.fx.B]] as const) {
          await api(state.app.baseUrl, who, 'GET', '/api/users/me', undefined, { 'x-forwarded-host': hostOf(org.slug) });
        }
        // One login (the viewer of A) that is also a member of B.
        await state.pool.query(
          `INSERT INTO "user" (id, org_id, username, email, full_name, org_role, subject)
           VALUES (gen_random_uuid(), $1, 'shared-login', 'shared-login@example.test', 'Shared Login', 'viewer', $2)`,
          [state.fx.B.orgId, state.fx.A.users.viewer.id],
        );
      });

      it('lists both organizations at either address and at the shared one', async () => {
        const both = [state.fx.A.slug, state.fx.B.slug].sort();
        const who = state.fx.A.users.viewer;
        expect(slugs(await ask(who, state.fx.A.slug))).toEqual(both);
        expect(slugs(await ask(who, 'app'))).toEqual(both);
        // At the address of B, where the login is a member by its own row.
        expect(slugs(await ask(who, state.fx.B.slug))).toEqual(both);
      });

      it('lists only the own organizations of another login, and nothing for a signed-out caller', async () => {
        expect(slugs(await ask(state.fx.B.users.admin, 'app'))).toEqual([state.fx.B.slug]);
        expect((await ask(null, 'app')).status).toBe(401);
        expect((await ask(null, state.fx.A.slug)).status).toBe(401);
      });

      it('leaves out an organization where the member row is turned off', async () => {
        await state.pool.query(`UPDATE "user" SET disabled_at = now() WHERE username = 'shared-login'`);
        expect(slugs(await ask(state.fx.A.users.viewer, 'app'))).toEqual([state.fx.A.slug]);
      });

      it('gives the shared address nothing else', async () => {
        const r = await api(state.app.baseUrl, state.fx.A.users.admin, 'GET', '/api/items', undefined, { 'x-forwarded-host': hostOf('app') });
        expect(r.status).toBe(404);
      });
    });

    describe('a guest, a member row with the guest role', () => {
      const at = () => ({ 'x-forwarded-host': hostOf(state.fx.A.slug) });
      let guest: { token: string; rowId: string };

      beforeAll(async () => {
        const subject = randomUUID();
        const rowId = randomUUID();
        await state.pool.query(
          `INSERT INTO "user" (id, org_id, username, email, full_name, org_role, subject)
           VALUES ($1, $2, 'outside-guest', 'outside-guest@example.test', 'Outside Guest', 'guest', $3)`,
          [rowId, state.fx.A.orgId, subject],
        );
        guest = {
          rowId,
          token: tokenFor(
            { id: subject, username: 'outside-guest', email: 'outside-guest@example.test', role: 'viewer', orgKey: 'A' },
            state.fx.A.slug,
          ),
        };
      });

      const get = (who: { token: string }, path: string) =>
        api(state.app.baseUrl, who, 'GET', path, undefined, at());

      it('is a member at the address and can read its own profile', async () => {
        const me = await get(guest, '/api/users/me');
        expect(me.status).toBe(200);
      });

      it('cannot reach what is shared with the whole organization, though a member can', async () => {
        const orgLayer = state.fx.A.items['data_layer:org']!;
        const orgMap = state.fx.A.items['map:org'];
        const viewer = state.fx.A.users.viewer;
        expect((await get(viewer, `/api/items/${orgLayer}`)).status).toBe(200);
        expect((await get(guest, `/api/items/${orgLayer}`)).status).toBe(404);
        expect((await get(guest, `/api/items/${orgLayer}/layers/${state.fx.A.layerId}/features`)).status).toBe(404);
        expect((await get(guest, `/api/items/${orgLayer}/geojson`)).status).toBe(404);
        if (orgMap) {
          expect((await get(viewer, `/api/items/${orgMap}/web-map.json`)).status).toBe(200);
          expect((await get(guest, `/api/items/${orgMap}/web-map.json`)).status).toBe(404);
        }
      });

      it('cannot reach a private item, and cannot write to one shared with the organization', async () => {
        const priv = state.fx.A.items['data_layer:private']!;
        expect((await get(guest, `/api/items/${priv}`)).status).toBe(404);
        const orgLayer = state.fx.A.items['data_layer:org']!;
        const write = await api(
          state.app.baseUrl, guest, 'POST', `/api/items/${orgLayer}/layers/${state.fx.A.layerId}/features`,
          { features: [] }, at(),
        );
        expect([403, 404]).toContain(write.status);
      });

      it('reads a public item, and an item shared with the guest', async () => {
        expect((await get(guest, `/api/items/${state.fx.A.items['data_layer:public']!}`)).status).toBe(200);
        const priv = state.fx.A.items['data_layer:private']!;
        await state.pool.query(
          `INSERT INTO item_share (item_id, principal_type, principal_id, permission) VALUES ($1, 'user', $2, 'view')`,
          [priv, guest.rowId],
        );
        try {
          // A fresh request: the person's cached view may hold for a moment.
          const shared = await get(guest, `/api/items/${priv}`);
          expect(shared.status).toBe(200);
          const home = await get(guest, '/api/items/shared-with-me');
          expect(home.status).toBe(200);
          const ids = (home.body as Array<{ id: string }>).map((i) => i.id);
          expect(ids).toEqual([priv]);
          const perms = await get(guest, `/api/items/${priv}/permissions`);
          expect(perms.status).toBe(200);
          expect(perms.body).toMatchObject({ canRead: true, canEdit: false, canAdmin: false });
          const batch = await get(guest, `/api/items/permissions?ids=${priv},${state.fx.A.items['data_layer:org']!}`);
          expect(Object.keys(batch.body as object)).toEqual([priv]);
        } finally {
          await state.pool.query(`DELETE FROM item_share WHERE item_id = $1 AND principal_id = $2`, [priv, guest.rowId]);
        }
      });

      it('may ask to upload an attachment, and nothing else', async () => {
        const presign = (kind: string) =>
          api(state.app.baseUrl, guest, 'POST', '/api/storage/presign-upload',
            { kind, contentType: 'image/png', sizeBytes: 1000 }, at());
        expect((await presign('feature-attachment')).status).toBe(201);
        for (const kind of ['item-file', 'item-thumb', 'user-avatar', 'org-hero', 'item-tile-layer', 'item-point-cloud', 'group-thumb']) {
          expect((await presign(kind)).status).toBe(404);
        }
      });

      it('gets 404 on routes that are not marked for guests, and sees no lists', async () => {
        for (const path of ['/api/items', '/api/groups', '/api/admin/users', '/api/users', '/api/users/me/api-keys']) {
          const r = await get(guest, path);
          expect([404]).toContain(r.status);
        }
      });
    });

    describe('addresses that belong to no org', () => {
      // The resolver remembers an answer for 30 seconds.
      const forgetAddresses = (): void => state.app.app.get(HostOrgResolver).clear();
      const at = (host: string | undefined): Promise<{ status: number; text: string }> =>
        api(
          state.app.baseUrl,
          null,
          'GET',
          '/api/public/landing',
          undefined,
          host === undefined ? { 'x-forwarded-host': '' } : { 'x-forwarded-host': host },
        );

      it('answer 404 for an unknown slug', async () => {
        expect((await at(`nobody.${SUITE_BASE_DOMAIN}`)).status).toBe(404);
      });

      it.each([
        'app',
        'auth',
        'www',
        'api',
        'admin',
        'status',
        'docs',
        'mail',
        'staging',
        'usercontent',
      ])('answer 404 for the reserved name %s', async (label) => {
        expect((await at(`${label}.${SUITE_BASE_DOMAIN}`)).status).toBe(404);
      });

      it('answer 404 for the bare base domain, a stranger host and no host at all', async () => {
        expect((await at(SUITE_BASE_DOMAIN)).status).toBe(404);
        expect((await at('evil.example')).status).toBe(404);
        expect((await at(`a.b.${SUITE_BASE_DOMAIN}`)).status).toBe(404);
        expect((await at(undefined)).status).toBe(404);
      });

      it('answer 404 for an org being set up or deleted', async () => {
        const slug = state.fx.B.slug;
        const set = async (st: string): Promise<void> => {
          await state.pool.query('UPDATE organization SET state = $2 WHERE slug = $1', [slug, st]);
        };
        try {
          for (const st of ['provisioning', 'deleting']) {
            await set(st);
            forgetAddresses();
            expect([st, (await at(hostOf(slug))).status]).toEqual([st, 404]);
          }
        } finally {
          await set('active');
          forgetAddresses();
        }
        expect((await at(hostOf(slug))).status).toBe(200);
      });

      it('answer for a read-only org, and for the admins of a suspended one only', async () => {
        const slug = state.fx.B.slug;
        const set = async (st: string): Promise<void> => {
          await state.pool.query('UPDATE organization SET state = $2 WHERE slug = $1', [slug, st]);
        };
        const adminAt = (): Promise<{ status: number; text: string }> =>
          api(state.app.baseUrl, state.fx.B.users.admin, 'GET', '/api/org-state', undefined, {
            'x-forwarded-host': hostOf(slug),
          });
        try {
          await set('read_only');
          forgetAddresses();
          expect((await at(hostOf(slug))).status).toBe(200);
          expect((await adminAt()).status).toBe(200);
          await set('suspended');
          forgetAddresses();
          // The public page is gone, the admin can still get in.
          expect((await at(hostOf(slug))).status).toBe(404);
          expect((await adminAt()).status).toBe(200);
        } finally {
          await set('active');
          forgetAddresses();
        }
        expect((await at(hostOf(slug))).status).toBe(200);
      });

      it('answer the organization finder on the shared address only', async () => {
        const ask = (host: string) =>
          api(
            state.app.baseUrl,
            null,
            'POST',
            '/api/public/org-finder',
            { email: 'nobody@example.org' },
            { 'x-forwarded-host': host },
          );
        expect((await ask(`app.${SUITE_BASE_DOMAIN}`)).status).toBe(202);
        expect((await ask(`auth.${SUITE_BASE_DOMAIN}`)).status).toBe(404);
        expect((await ask('evil.example')).status).toBe(404);
      });

      it('leave the operator interface alone', async () => {
        const r = await api(state.app.baseUrl, null, 'GET', '/api/operator/v1/health');
        // Its own answer (it has no token here), not the address check's.
        expect(r.text).toContain('requestId');
      });

      it('leave the health probe alone', async () => {
        const r = await api(state.app.baseUrl, null, 'GET', '/health');
        expect([r.status, r.text.slice(0, 120)]).toEqual([200, expect.any(String)]);
      });
    });

    describe('a signed-out request is about the org of its address', () => {
      it('shows that org landing page', async () => {
        const r = await api(state.app.baseUrl, null, 'GET', '/api/public/landing', undefined, {
          'x-forwarded-host': hostOf(state.fx.A.slug),
        });
        expect(r.status).toBe(200);
        expect((r.body as { org: { slug: string } }).org.slug).toBe(state.fx.A.slug);
      });

      it('refuses ?org= naming another org', async () => {
        const r = await api(
          state.app.baseUrl,
          null,
          'GET',
          `/api/public/landing?org=${state.fx.B.slug}`,
          undefined,
          { 'x-forwarded-host': hostOf(state.fx.A.slug) },
        );
        expect(r.status).toBe(404);
        expect(r.text).not.toContain(state.fx.B.slug.toUpperCase());
      });

      it('writes links on its own address and on no other', async () => {
        const hostAddr = hostOf(state.fx.A.slug);
        const r = await api(state.app.baseUrl, null, 'GET', '/api/public/ogc', undefined, {
          'x-forwarded-host': hostAddr,
        });
        expect(r.status).toBe(200);
        expect(r.text).toContain(`https://${hostAddr}/api/public/ogc`);
        expect(r.text).not.toContain(hostOf(state.fx.B.slug));
        expect(r.text).not.toContain('127.0.0.1');
      });
    });
  },
);

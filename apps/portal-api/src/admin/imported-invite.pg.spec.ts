// SPDX-License-Identifier: AGPL-3.0-or-later
//
// People an import created (disabled, no sign-in account) get an account
// and are enabled when an admin invites them. Real database, real
// request pipeline, in-memory Keycloak realm. Skips without
// TEST_DATABASE_URL.

import { runAsOrg } from '../common/tenant-context.js';
import { api } from '../testing/isolation/seed.js';
import { startSuite, stopSuite, type SuiteState } from '../testing/isolation/suite.js';
import { ImportedInviteService } from './imported-invite.service.js';
import { KeycloakSyncService } from './keycloak-sync.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(300_000);

type Body = any;

d('inviting imported people (many orgs)', () => {
  let state: SuiteState;
  let seq = 0;

  beforeAll(async () => {
    state = await startSuite('multi', TEST_URL!);
  });
  afterAll(async () => {
    await stopSuite(state, TEST_URL!, 'multi');
  });

  /** A person as the importer writes them: disabled, no sign-in account. */
  async function imported(
    orgId: string,
    over: { email?: string; role?: string; disabled?: boolean } = {},
  ): Promise<{ id: string; username: string; email: string }> {
    seq += 1;
    const id = `00000000-0000-4000-8000-${String(900000 + seq).padStart(12, '0')}`;
    const username = `imp-${seq}-${process.pid}`;
    const email = over.email ?? `${username}@example.test`;
    await state.pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role, disabled_at, pending_invite_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${over.disabled === false ? 'NULL, NULL' : 'now(), now()'})`,
      [id, orgId, username, email, `Imported Person ${seq}`, over.role ?? 'contributor'],
    );
    return { id, username, email };
  }
  const row = async (id: string) =>
    (await state.pool.query('SELECT disabled_at FROM "user" WHERE id = $1', [id])).rows[0];
  const realmByName = (username: string) =>
    [...state.app.realm.users.values()].find((u) => u.username === username);
  const A = () => state.fx.A;
  const B = () => state.fx.B;
  const call = (who: 'A' | 'B', method: string, path: string, body?: unknown) =>
    api(state.fx.baseUrl, who === 'A' ? A().users.admin : B().users.admin, method, path, body);

  it('lists only the caller org, and only people who cannot sign in yet', async () => {
    const a = await imported(A().orgId);
    const b = await imported(B().orgId);
    await imported(A().orgId, { disabled: false });
    const r = await call('A', 'GET', '/api/admin/users/imported');
    expect(r.status).toBe(200);
    const ids = (r.body as Body[]).map((p) => p.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    expect((r.body as Body[]).every((p) => p.hasAccount === false)).toBe(true);
  });

  it('survives the Keycloak sync between the import and the invite', async () => {
    const p = await imported(A().orgId);
    // An ordinary local person the realm does not know: the control, so
    // the test shows the sync's soft-delete pass really ran.
    const ghost = await imported(A().orgId, { disabled: false });
    const sync = state.app.app.get(KeycloakSyncService);
    const r = await sync.reconcileAll();
    expect(r.skipped).toBe(false);
    const deleted = async (id: string) =>
      (await state.pool.query('SELECT deleted_at FROM "user" WHERE id = $1', [id])).rows[0]
        .deleted_at;
    expect(await deleted(ghost.id)).not.toBeNull();
    expect(await deleted(p.id)).toBeNull();

    const list = await call('A', 'GET', '/api/admin/users/imported');
    expect((list.body as Body[]).map((x) => x.id)).toContain(p.id);
    const inv = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    expect(inv.body).toMatchObject({ outcome: 'invited' });
    expect((await row(p.id)).disabled_at).toBeNull();
    // After the invite the person is a normal realm user: a later sync keeps them.
    await sync.reconcileAll();
    expect(await deleted(p.id)).toBeNull();
  });

  it('creates the account, sends the setup email, enables the person, and audits it', async () => {
    const p = await imported(A().orgId, { role: 'contributor' });
    const emailsBefore = state.app.realm.setupEmails.length;
    const r = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: p.id, outcome: 'invited', emailSent: true });

    const account = realmByName(p.username)!;
    expect(account).toBeDefined();
    expect(account.attributes).toMatchObject({ org: [A().slug], org_role: ['contributor'] });
    expect(state.app.realm.setupEmails).toHaveLength(emailsBefore + 1);
    expect((await row(p.id)).disabled_at).toBeNull();

    const audit = await state.pool.query(
      `SELECT outcome, actor_user_id FROM admin_audit_event
       WHERE action = 'user.invite' AND target_id = $1`,
      [p.id],
    );
    expect(audit.rows).toEqual([{ outcome: 'succeeded', actor_user_id: A().users.admin.id }]);
  });

  it('does nothing the second time', async () => {
    const p = await imported(A().orgId);
    await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    const accounts = state.app.realm.users.size;
    const emails = state.app.realm.setupEmails.length;
    const r = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: 'nothing_to_do' });
    expect(state.app.realm.users.size).toBe(accounts);
    expect(state.app.realm.setupEmails).toHaveLength(emails);
  });

  it('answers 404 to the admin of another org and changes nothing', async () => {
    const p = await imported(A().orgId);
    const accounts = state.app.realm.users.size;
    const r = await call('B', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    expect(r.status).toBe(404);
    expect(state.app.realm.users.size).toBe(accounts);
    expect((await row(p.id)).disabled_at).not.toBeNull();
    // Named in a bigger batch, a foreign id is left out the same way.
    const batch = await call('B', 'POST', '/api/admin/users/imported/invite', {
      ids: [p.id, 'not-an-id'],
    });
    expect(batch.status).toBe(200);
    expect((batch.body as Body).results).toEqual([]);
    expect((await row(p.id)).disabled_at).not.toBeNull();
  });

  it('invites everyone waiting, and leaves alone anyone it should not touch', async () => {
    const fresh = await imported(A().orgId);
    const noMail = await imported(A().orgId, { email: 'someone@local.gratisgis' });
    const turnedOff = await imported(A().orgId);
    state.app.realm.add({
      id: '00000000-0000-4000-8000-000000000f01',
      username: turnedOff.username,
      email: 'other-address@example.test',
      org: A().slug,
      orgRole: 'viewer',
    });
    const taken = await imported(A().orgId, { email: 'taken@example.test' });
    state.app.realm.add({
      id: '00000000-0000-4000-8000-000000000f02',
      username: 'someone-else',
      email: 'taken@example.test',
      org: B().slug,
      orgRole: 'viewer',
    });

    const r = await call('A', 'POST', '/api/admin/users/imported/invite', {});
    expect(r.status).toBe(200);
    const byId = new Map(((r.body as Body).results as Body[]).map((x) => [x.id, x.outcome]));
    expect(byId.get(fresh.id)).toBe('invited');
    expect(byId.get(noMail.id)).toBe('no_email');
    expect(byId.get(turnedOff.id)).toBe('has_account');
    expect(byId.get(taken.id)).toBe('address_unavailable');
    expect((await row(fresh.id)).disabled_at).toBeNull();
    for (const p of [noMail, turnedOff, taken]) {
      expect((await row(p.id)).disabled_at).not.toBeNull();
    }
    // Org B's waiting people were not in the batch.
    const b = await imported(B().orgId);
    expect(byId.has(b.id)).toBe(false);
    expect((await row(b.id)).disabled_at).not.toBeNull();
  });

  it('enables the person even when the setup email cannot be sent, and says so', async () => {
    const p = await imported(A().orgId);
    state.app.realm.onCall = (m) => {
      if (m === 'sendExecuteActionsEmail') throw new Error('smtp down');
    };
    try {
      const r = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
      expect(r.body).toMatchObject({ outcome: 'invited', emailSent: false });
    } finally {
      state.app.realm.onCall = undefined;
    }
    expect((await row(p.id)).disabled_at).toBeNull();
  });

  it('leaves the person disabled when the account cannot be created, so a retry works', async () => {
    const p = await imported(A().orgId);
    state.app.realm.onCall = (m) => {
      if (m === 'createUser') throw new Error('keycloak down');
    };
    try {
      const r = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
      expect(r.body).toMatchObject({ outcome: 'failed' });
    } finally {
      state.app.realm.onCall = undefined;
    }
    expect((await row(p.id)).disabled_at).not.toBeNull();
    const again = await call('A', 'POST', `/api/admin/users/imported/${p.id}/invite`, {});
    expect(again.body).toMatchObject({ outcome: 'invited' });
  });

  it('serves the operator command: every waiting person of one org, no actor', async () => {
    const one = await imported(B().orgId);
    const two = await imported(B().orgId, { role: 'viewer' });
    const other = await imported(A().orgId);
    const service = state.app.app.get(ImportedInviteService);
    const results = await runAsOrg(B().orgId, () =>
      service.inviteAllWaiting(
        { id: B().orgId, slug: B().slug },
        { sendSetupEmail: false, actorUserId: null },
      ),
    );
    const outcomes = new Map(results.map((r) => [r.id, r.outcome]));
    expect(outcomes.get(one.id)).toBe('invited');
    expect(outcomes.get(two.id)).toBe('invited');
    expect(outcomes.has(other.id)).toBe(false);
    expect(realmByName(one.username)!.attributes).toMatchObject({ org: [B().slug] });
    expect((await row(other.id)).disabled_at).not.toBeNull();
  });
});

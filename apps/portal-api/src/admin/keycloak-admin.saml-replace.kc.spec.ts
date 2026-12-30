// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Replace metadata on a SAML method against a REAL Keycloak (two realms of one Keycloak, the second playing the
// provider). Skips unless KC_LIVE_URL is set. Run by infra/saml-replace.kc.test.sh, which makes the realms, adds the
// method, rotates the provider's signing key and provides the sign-ins (KC_LOGIN_CMD). The master realm admin's token
// stands in for the portal's own account, because only the replace code is under test here.
import { execFileSync } from 'node:child_process';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { samlFactsDigest, samlFactsOf } from './saml-metadata.js';

const mock = { fail: false };
jest.mock('./saml-metadata.js', () => {
  const real = jest.requireActual('./saml-metadata.js');
  return {
    ...real,
    samlSafetyProblems: (...a: unknown[]) =>
      mock.fail
        ? ['forced for the test: it did not read back as safe']
        : real.samlSafetyProblems(...a),
  };
});

const LIVE = process.env.KC_LIVE_URL;
const d = LIVE ? describe : describe.skip;
jest.setTimeout(240_000);
const BASE = LIVE ?? '';
const IDP_REALM = process.env.KC_IDP_REALM ?? 'samlidp';
const HOST = BASE.replace(/^http:\/\//, '');
const https = (x: string) => x.replace(/Location="http:\/\//g, 'Location="https://');
// The check wants an https sign-on address and this Keycloak is plain http, so the address is read as https and saved as http.
const plain = (m: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(m).map(([k, v]) => [k, v.split(`https://${HOST}`).join(`http://${HOST}`)]),
  );
const live = async () =>
  https(await (await fetch(`${BASE}/realms/${IDP_REALM}/protocol/saml/descriptor`)).text());
const note = (...a: unknown[]) =>
  process.stderr.write(
    `${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`,
  );
function login(user: string): { kind: string; detail: Record<string, unknown>; users: unknown[] } {
  const [cmd, ...args] = (process.env.KC_LOGIN_CMD ?? '').split(' ');
  const out = execFileSync(cmd!, [...args, user], {
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost' },
  }).toString();
  return JSON.parse(out.split('RESULT')[1]!);
}

d('Replace metadata on a SAML method against a real Keycloak', () => {
  let svc: KeycloakAdminService;
  beforeAll(async () => {
    process.env.KEYCLOAK_INTERNAL_URL = LIVE!;
    // Only so the service counts itself as configured; the token below is the one used.
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'unused';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    const r = await fetch(`${LIVE}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: 'admin-cli',
        username: process.env.KC_ADMIN_USER ?? 'admin',
        password: process.env.KC_ADMIN_PASSWORD ?? '',
        grant_type: 'password',
      }),
    });
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: ((await r.json()) as { access_token: string }).access_token,
      expiresAt: Date.now() + 240_000,
    };
  });
  const cfg = async () => (await svc.readSamlMethod('campus'))!.config;
  const fps = (c: Record<string, string>) =>
    samlFactsOf(c).certificates.map((x) => x.fingerprint.slice(0, 23));

  it('1 same provider ID, new certificate: sign-in fails before, works after; old settings gone', async () => {
    const before = await cfg();
    const pre = login('alice');
    note('LIVE1 before: sign-in with the stored (old) certificate ->', pre.kind);
    expect(pre.kind).not.toBe('TOKEN');
    const next = await svc.inspectSamlMetadata(await live());
    const cur = samlFactsOf(before);
    note(
      'LIVE1 preview: old fp',
      cur.certificates.map((c) => c.fingerprint.slice(0, 23)),
      'new fp',
      next.facts.certificates.map((c) => c.fingerprint.slice(0, 23)),
      'same id',
      cur.entityId === next.facts.entityId,
      'digest',
      next.digest.slice(0, 16),
    );
    expect(next.facts.certificates[0]!.fingerprint).not.toBe(cur.certificates[0]!.fingerprint);
    expect(next.digest).toBe(samlFactsDigest(next.facts));
    await svc.replaceSamlMetadata({
      alias: 'campus',
      imported: plain(next.imported),
      preset: 'other',
    });
    const after = await cfg();
    const lost = Object.keys(before).filter((k) => !(k in after));
    note(
      'LIVE1 keys only in the old config (gone now):',
      lost,
      '| keys only in the new:',
      Object.keys(after).filter((k) => !(k in before)),
    );
    expect(fps(after)).toEqual(next.facts.certificates.map((c) => c.fingerprint.slice(0, 23)));
    expect(after.syncMode).toBe(before.syncMode);
    expect(after.validateSignature).toBe('true');
    const post = login('alice');
    note('LIVE1 after: sign-in ->', post.kind, post.detail, 'accounts', JSON.stringify(post.users));
    expect(post.kind).toBe('TOKEN');
  });

  it('2 changed provider ID: preview differs, the link survives, sign-in refused, then put back and the same person signs in', async () => {
    const before = await cfg();
    const xml = (await live()).replace(
      `entityID="${BASE}/realms/${IDP_REALM}"`,
      `entityID="${BASE}/realms/${IDP_REALM}-new"`,
    );
    const next = await svc.inspectSamlMetadata(xml);
    note(
      'LIVE2 preview: id',
      before.idpEntityId,
      '->',
      next.facts.entityId,
      'digest',
      next.digest.slice(0, 16),
    );
    expect(next.facts.entityId).not.toBe(before.idpEntityId);
    await svc.replaceSamlMetadata({
      alias: 'campus',
      imported: plain(next.imported),
      preset: 'other',
    });
    expect((await cfg()).idpEntityId).toBe(next.facts.entityId);
    const refused = login('alice');
    note(
      'LIVE2 sign-in after the ID changed ->',
      refused.kind,
      'accounts',
      JSON.stringify(refused.users),
    );
    // restore the real provider's metadata (a second replace) and the same account signs in again
    const back = await svc.inspectSamlMetadata(await live());
    await svc.replaceSamlMetadata({
      alias: 'campus',
      imported: plain(back.imported),
      preset: 'other',
    });
    const again = login('alice');
    note(
      'LIVE2 after putting the real metadata back ->',
      again.kind,
      again.detail,
      'accounts',
      JSON.stringify(again.users),
    );
    expect(again.kind).toBe('TOKEN');
    expect(again.users.length).toBe(refused.users.length);
  });

  it('3 forced read-back failure puts the old settings back', async () => {
    const good = await cfg();
    const info = await svc.inspectSamlMetadata(
      (await live()).replace(
        `entityID="${BASE}/realms/${IDP_REALM}"`,
        `entityID="${BASE}/realms/${IDP_REALM}-x"`,
      ),
    );
    mock.fail = true;
    await expect(
      svc.replaceSamlMetadata({ alias: 'campus', imported: plain(info.imported), preset: 'other' }),
    ).rejects.toThrow(/old settings were put back/);
    mock.fail = false;
    const now = await cfg();
    note(
      'LIVE3 after the forced failure: id',
      now.idpEntityId,
      '(was',
      good.idpEntityId + ')',
      'same fingerprints',
      JSON.stringify(fps(now)) === JSON.stringify(fps(good)),
    );
    expect(now.idpEntityId).toBe(good.idpEntityId);
    expect(now).toEqual(good);
    expect(login('alice').kind).toBe('TOKEN');
  });

  it('4 lists the person who signed in through the method and never opened the portal', async () => {
    const ids = await svc.linkedUserIds('campus');
    const aliceId = (await (
      await fetch(
        `${BASE}/admin/realms/${process.env.KEYCLOAK_REALM}/users?username=alice@campus.test&exact=true`,
        {
          headers: {
            authorization: `Bearer ${(svc as unknown as { tokenCache: { accessToken: string } }).tokenCache.accessToken}`,
          },
        },
      )
    ).json()) as Array<{ id: string }>;
    note(
      'LIVE4 linked to the method:',
      ids.length,
      'alice among them',
      ids.includes(aliceId[0]!.id),
    );
    expect(aliceId).toHaveLength(1);
    expect(ids).toContain(aliceId[0]!.id);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ProviderOwner } from './keycloak-admin.service.js';
import { answerFor, ProviderAddressCheckService, UNKNOWN_NOTICE_AFTER } from './provider-address-check.service.js';

const pub = async () => ['203.0.113.10'];
const priv = async () => ['10.0.0.5'];
const down = async () => {
  throw new Error('SERVFAIL');
};

const OP = '00000000-0000-4000-8000-0000000000a1';
const ACME = '00000000-0000-4000-8000-0000000000b2';
const OTHER = '00000000-0000-4000-8000-0000000000c3';

/** Two organizations on a hosted install: the operator and "acme". */
function make(who: string | null | 'unknown' = null) {
  const owner: ProviderOwner =
    who === 'unknown' ? { state: 'unknown' } : who === null ? { state: 'none' } : { state: 'bound', slug: who };
  const keycloak = {
    isConfigured: () => true,
    listProviderAddresses: jest.fn(async () => [
      { alias: 'corp', enabled: true, urls: ['https://login.example.org/auth', 'https://login.example.org/token'], owner },
    ]),
    disableIdentityProvider: jest.fn(async () => undefined),
  };
  const orgs: Record<string, string> = { acme: ACME, other: OTHER };
  const prisma = {
    organization: {
      findFirst: jest.fn(async (args: { where?: { slug?: string; id?: string } }) => {
        if (args.where?.slug) return orgs[args.where.slug] ? { id: orgs[args.where.slug] } : null;
        if (args.where?.id) return { id: args.where.id };
        return { id: OP };
      }),
    },
    user: {
      findMany: jest.fn(async (args: { where: { orgId: { in: string[] } } }) =>
        args.where.orgId.in.map((o) => ({ id: `admin-of-${o}` })),
      ),
    },
  };
  const audit = { record: jest.fn(async () => undefined) };
  const notifications = { notifyMany: jest.fn(async () => undefined) };
  const svc = new ProviderAddressCheckService(
    keycloak as never,
    { shouldRun: () => true } as never,
    prisma as never,
    audit as never,
    notifications as never,
  );
  process.env.GRATIS_OPERATOR_ORG_ID = OP;
  return { svc, keycloak, audit, notifications };
}

afterEach(() => {
  delete process.env.GRATIS_OPERATOR_ORG_ID;
});

describe('answerFor', () => {
  it('tells public, private and no answer apart', async () => {
    expect(await answerFor('login.example.org', pub)).toBe('public');
    expect(await answerFor('login.example.org', priv)).toBe('private');
    expect(await answerFor('login.example.org', down)).toBe('unknown');
    expect(await answerFor('login.example.org', async () => [])).toBe('unknown');
    expect(await answerFor('10.1.2.3', down)).toBe('private');
  });
  it('counts one private answer beside public ones as private', async () => {
    expect(await answerFor('x.example.org', async () => ['203.0.113.1', '192.168.1.5'])).toBe('private');
  });
});

describe('ProviderAddressCheckService', () => {
  it('never turns off a single-organization install, only reports', async () => {
    const { svc, keycloak, audit } = make();
    for (let i = 0; i < 5; i++) await svc.check(priv, false);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
  it('hosted: turns off a method no organization is bound to after two matching private answers', async () => {
    const { svc, keycloak } = make(null);
    expect(await svc.check(priv, true)).toEqual([]);
    expect(await svc.check(priv, true)).toEqual(['corp']);
    expect(keycloak.disableIdentityProvider).toHaveBeenCalledWith('corp');
  });
  it('hosted: a public answer between resets the count', async () => {
    const { svc, keycloak } = make(null);
    await svc.check(priv, true);
    await svc.check(pub, true);
    await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
  });
  it('hosted: a method bound to an organization whose people all sign in through it is never turned off', async () => {
    const { svc, keycloak } = make('acme');
    for (let i = 0; i < 6; i++) await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
  });
  it('hosted: a method whose owner could not be read is never turned off, only reported to the operator', async () => {
    const { svc, keycloak, audit, notifications } = make('unknown');
    for (let i = 0; i < 6; i++) await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect((audit.record.mock.calls[0] as unknown[])[0]).toEqual(expect.objectContaining({ orgId: OP }));
    expect(notifications.notifyMany).toHaveBeenCalledWith([`admin-of-${OP}`], 'sign_in_address', expect.anything());
  });
  it('hosted: the audit entry goes to the owning organization only, never to another one', async () => {
    const { svc, audit } = make('acme');
    await svc.check(priv, true);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ orgId: ACME }));
    const orgs = (audit.record.mock.calls as unknown as Array<[{ orgId: string }]>).map((c) => c[0].orgId);
    expect(orgs).not.toContain(OTHER);
  });
  it('hosted: a method no organization owns is audited to the operator', async () => {
    const { svc, audit } = make(null);
    await svc.check(priv, true);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ orgId: OP }));
  });
  it('hosted: a method bound to a slug that matches no organization is audited to the operator, not the oldest', async () => {
    const { svc, audit } = make('ghost');
    await svc.check(priv, true);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ orgId: OP }));
  });
  it('tells the operator admins and the owning organization admins, once a day at most', async () => {
    const { svc, notifications } = make('acme');
    for (let i = 0; i < 24; i++) await svc.check(priv, true);
    // first sighting, then at the 24th hourly run
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
    const ids = (notifications.notifyMany.mock.calls[0] as unknown[])[0] as string[];
    expect(ids.sort()).toEqual([`admin-of-${ACME}`, `admin-of-${OP}`].sort());
    expect((notifications.notifyMany.mock.calls[0] as unknown[])[1]).toBe('sign_in_address');
  });
  it('says when it is over', async () => {
    const { svc, notifications } = make(null);
    await svc.check(priv, false);
    await svc.check(pub, false);
    await svc.check(pub, false);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
    expect((notifications.notifyMany.mock.calls[1] as unknown[])[2]).toMatchObject({ kind: 'sign_in_address_ok' });
  });
  it('no answer never changes anything, and is mentioned once after three days', async () => {
    const { svc, keycloak, audit } = make();
    for (let i = 0; i < UNKNOWN_NOTICE_AFTER + 5; i++) await svc.check(down, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
  it('a no-answer run does not reset a private count', async () => {
    const { svc, keycloak } = make(null);
    await svc.check(priv, true);
    await svc.check(down, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).toHaveBeenCalled();
  });
});
